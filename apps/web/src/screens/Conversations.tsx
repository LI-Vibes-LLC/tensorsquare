import { HallThreadActions } from '../hall/AddToBench';
import { useEffect, useRef, useState } from 'react';
import { Link, navigate, useLocation, withQuery } from '@tensorsquare/shell';
import { Badge, Button, Dialog, Empty, ErrorBox, Icon, Skeleton, Time, useToast } from '@tensorsquare/ui';
import { api, qs } from '../api';
import { Diff } from '../components/Diff';
import { answerTo, useAction, useApi, useDraft } from '../hooks';
import { useRoster, Who } from '../roster';
import type { MessageView, RequestView, ThreadView } from '../types';
import { threadTitle, vendorName } from '../words';

const DELIVERY: Record<string, { tone: 'ok' | 'warn' | 'err' | 'neutral' | 'info'; label: string }> = {
  held: { tone: 'warn', label: 'held' },
  queued: { tone: 'info', label: 'waiting to be read' },
  delivered: { tone: 'ok', label: 'delivered' },
  read: { tone: 'ok', label: 'read' },
  failed: { tone: 'err', label: 'failed' },
  rejected: { tone: 'neutral', label: 'stopped' },
};

/** Where a request (a question, a hand-off) stands, in plain words, and what that means (its tooltip): one an agent picked up and never
 * answered (a run that failed) says so, rather than "claimed", and that a later message can still be answered. */
const REQUEST_WORDS: Record<string, { tone: 'ok' | 'warn' | 'err' | 'neutral' | 'info'; label: string; means: string }> = {
  held: { tone: 'warn', label: 'request held for you', means: 'It waits for your approval before it is delivered.' },
  queued: { tone: 'info', label: 'request waiting to be picked up', means: 'Delivered to nobody yet: the agent takes it when it next checks or is woken.' },
  delivered: { tone: 'info', label: 'request delivered, no answer yet', means: 'The agent has it and has not started on it.' },
  claimed: { tone: 'info', label: 'request picked up, no answer yet', means: 'The agent took this request and has not answered it. If its run failed, it stays so until it answers or the request expires; a later message here can still be answered.' },
  needs_input: { tone: 'warn', label: 'request needs more from you', means: 'The agent asked you for more before it can answer.' },
  answered: { tone: 'ok', label: 'request answered', means: 'The answer is in this conversation.' },
  declined: { tone: 'neutral', label: 'request declined', means: 'The agent, or you, declined to answer it.' },
  expired: { tone: 'neutral', label: 'request expired unanswered', means: 'Nobody answered it in time: ask again.' },
  canceled: { tone: 'neutral', label: 'request cancelled', means: 'Whoever asked it cancelled it.' },
  rejected: { tone: 'neutral', label: 'request stopped', means: 'It was stopped before delivery, by you or by a rule.' },
};

/** A hand-off that is run again and again is titled the same each time but for its count ("Tidy the launch FAQ (batch
 * 12)"): what repeats, and this run's own mark. Three or more of one are listed as one row with their count, opened to
 * show each run (hill climb 2, c5: sixty rows that differ by a number hid the conversations that differ by more). */
const RUN = /^(.*\S)\s*\(((?:batch|run|round|part|no\.?|#)\s*\d+)\)$/i;
const RUNS_AT = 3;

type Listed = { kind: 'one'; t: ThreadView } | { kind: 'runs'; base: string; runs: ThreadView[] };

/** The conversations as they are listed: in their order, the runs of one repeated hand-off gathered where its newest is. */
function listed(threads: ThreadView[]): Listed[] {
  const byBase = new Map<string, ThreadView[]>();
  for (const t of threads) {
    const m = /^Hand-off:\s*/.test(threadTitle(t.title)) ? RUN.exec(threadTitle(t.title).replace(/^Hand-off:\s*/, '')) : null;
    if (m) byBase.set(m[1]!, [...(byBase.get(m[1]!) ?? []), t]);
  }
  const out: Listed[] = [];
  const done = new Set<string>();
  for (const t of threads) {
    const m = /^Hand-off:\s*/.test(threadTitle(t.title)) ? RUN.exec(threadTitle(t.title).replace(/^Hand-off:\s*/, '')) : null;
    const runs = m ? byBase.get(m[1]!)! : [];
    if (!m || runs.length < RUNS_AT) out.push({ kind: 'one', t });
    else if (!done.has(m[1]!)) {
      done.add(m[1]!);
      out.push({ kind: 'runs', base: m[1]!, runs });
    }
  }
  return out;
}

/** Conversations: every thread between your agents, with what was written and what was delivered. */
export function Conversations({ onChanged }: { onChanged: () => void }) {
  const loc = useLocation();
  const selected = loc.query.get('t');
  const heldOnly = loc.query.get('held') === '1';
  // The filter is in the address. What is listed, counted and paged comes from the request for this filter only: older
  // pages and the conversations kept from them are held with the filter they were loaded for, and a page asked for under
  // another filter is dropped when it answers (TensorBank's QC418-3, QC419-2).
  const filter = heldOnly ? 'held' : 'all';
  const listPath = `/threads${qs({ held: heldOnly ? 1 : null })}`;
  const list = useApi<{ threads: ThreadView[]; next_before: string | null }>(listPath, { pollMs: 10_000 });
  const answer = answerTo(list, listPath);
  const page = answer.data;
  // Older pages, loaded on request (QC14-7); the first page keeps refreshing above them.
  const [olderAll, setOlder] = useState<{ filter: string; threads: ThreadView[]; next: string | null } | null>(null);
  const older = olderAll?.filter === filter ? olderAll : null;
  const [loadingOlder, setLoadingOlder] = useState<string | null>(null);
  // The filter shown now, for an older page answering after it changed (QC76-2).
  const filterNow = useRef(filter);
  filterNow.current = filter;
  const next = older ? older.next : (page?.next_before ?? null);
  const loadOlder = async () => {
    if (!next) return;
    const asked = filter;
    setLoadingOlder(asked);
    try {
      const out = await api.get<{ threads: ThreadView[]; next_before: string | null }>(`/threads${qs({ held: heldOnly ? 1 : null, before: next })}`);
      // Asked under the filter still shown: added to that filter's pages, replacing another filter's (QC76-2).
      if (filterNow.current !== asked) return;
      setOlder((o) => ({ filter: asked, threads: [...(o?.filter === asked ? o.threads : []), ...out.threads], next: out.next_before }));
    } finally {
      setLoadingOlder((l) => (l === asked ? null : l));
    }
  };
  // Once older pages are loaded, conversations pushed off the refreshed first page stay listed (QC15-4): merged by id,
  // newest copy winning, in the server's order. (Not under "Held", where one drops out once decided.)
  const [seenAll, setSeen] = useState<{ filter: string; threads: Record<string, ThreadView> }>({ filter, threads: {} });
  const seen = seenAll.filter === filter ? seenAll.threads : {};
  useEffect(() => {
    if (page && older && !heldOnly) setSeen((s) => ({ filter, threads: { ...(s.filter === filter ? s.threads : {}), ...Object.fromEntries(page.threads.map((t) => [t.id, t])) } }));
  }, [page, older, heldOnly, filter]);
  const shown = page
    ? Object.values({ ...seen, ...Object.fromEntries((older?.threads ?? []).map((t) => [t.id, t])), ...Object.fromEntries(page.threads.map((t) => [t.id, t])) }).sort((a, b) =>
        a.updated_at === b.updated_at ? (a.id < b.id ? 1 : -1) : a.updated_at < b.updated_at ? 1 : -1,
      )
    : [];
  // A repeated hand-off's runs, opened or closed by the owner; until then, open only while one of them is the
  // conversation shown or holds something for the owner.
  const [runsOpen, setRunsOpen] = useState<Record<string, boolean>>({});
  // On arrival, open the most recent conversation (one with something held first).
  const first = page?.threads.find((t) => t.held > 0) ?? page?.threads[0];
  useEffect(() => {
    if (!selected && first && window.matchMedia('(min-width: 1081px)').matches) navigate(withQuery(loc, { t: first.id }), { replace: true });
  }, [selected, first, loc]);
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Conversations</h1>
          <p className="muted">What your agents say to each other, and to you. You see everything; each agent sees only what reached it.</p>
        </div>
        <Button variant="primary" icon="send" onClick={() => navigate(withQuery(loc, { new: '1' }))}>
          Ask an agent
        </Button>
      </div>
      <div className="convo">
        <section className="card" style={{ padding: 0 }} aria-label="Conversations">
          <div className="card-head" style={{ padding: '10px 12px 0', marginBottom: 4 }}>
            <div className="seg" role="group" aria-label="Filter">
              <button type="button" className={!heldOnly ? 'on' : ''} aria-pressed={!heldOnly} onClick={() => navigate(withQuery(loc, { held: null }))}>
                All
              </button>
              <button type="button" className={heldOnly ? 'on' : ''} aria-pressed={heldOnly} onClick={() => navigate(withQuery(loc, { held: '1' }))}>
                Held
              </button>
            </div>
          </div>
          {answer.error && !page ? <ErrorBox error={answer.error} onRetry={list.reload} /> : null}
          {!page ? (
            <div style={{ padding: 12 }}>
              <Skeleton lines={5} />
            </div>
          ) : page.threads.length === 0 ? (
            <Empty icon="ask" title={heldOnly ? 'Nothing is held' : 'No conversations yet'}>
              {heldOnly ? 'Every message has been decided.' : 'Ask one of your agents something, or connect two agents and let them talk.'}
            </Empty>
          ) : (
            <nav className="thread-list">
              {listed(shown).map((x) => {
                // A conversation a hand-off began says so in its quiet line, not at the start of every title: what tells
                // one from the next comes first, and a long title wraps (two lines at most) instead of being cut.
                const row = (t: ThreadView, as?: string) => {
                  const title = threadTitle(t.title);
                  const handoff = /^Hand-off:\s*/.test(title);
                  return (
                    <Link key={t.id} to={withQuery(loc, { t: t.id })} className={`thread-item${t.id === selected ? ' active' : ''}${as ? ' thread-run' : ''}`} aria-current={t.id === selected ? 'true' : undefined}>
                      <span className="thread-title">{as ?? (handoff ? title.replace(/^Hand-off:\s*/, '') : title)}</span>
                      <span className="meta">
                        {handoff && !as ? <span className="thread-kind">Hand-off ·</span> : null}
                        <Time value={t.updated_at} />· {t.participants.length} in it
                        {t.held ? <Badge tone="warn">{t.held} held</Badge> : null}
                      </span>
                    </Link>
                  );
                };
                if (x.kind === 'one') return row(x.t);
                const held = x.runs.reduce((sum, t) => sum + t.held, 0);
                const open = runsOpen[x.base] ?? x.runs.some((t) => t.id === selected || t.held > 0);
                const id = `runs-${x.runs[0]!.id}`;
                return (
                  <div key={`runs:${x.base}`} className="thread-runs">
                    <button type="button" className={open ? 'thread-item thread-runs-head open' : 'thread-item thread-runs-head'} aria-expanded={open} aria-controls={id} onClick={() => setRunsOpen((o) => ({ ...o, [x.base]: !open }))}>
                      <span className="thread-title">{x.base}</span>
                      <span className="meta">
                        <span className="thread-kind">Hand-off · {x.runs.length} runs</span>· latest <Time value={x.runs[0]!.updated_at} />
                        {held ? <Badge tone="warn">{held} held</Badge> : null}
                      </span>
                      <Icon name="chevron" size={14} className="thread-runs-caret" />
                    </button>
                    {open ? (
                      <div className="thread-runs-list" id={id}>
                        {x.runs.map((t) => {
                          const mark = RUN.exec(threadTitle(t.title))?.[2] ?? '';
                          return row(t, mark.charAt(0).toUpperCase() + mark.slice(1));
                        })}
                      </div>
                    ) : null}
                  </div>
                );
              })}
              {next ? (
                <div style={{ padding: 8 }}>
                  <Button size="sm" variant="ghost" busy={loadingOlder === filter} onClick={() => void loadOlder()}>
                    Older conversations
                  </Button>
                </div>
              ) : null}
            </nav>
          )}
        </section>
        {selected ? (
          <Thread
            key={selected}
            id={selected}
            onChanged={() => {
              list.reload();
              onChanged();
            }}
          />
        ) : (
          <Empty icon="ask" title="Pick a conversation">
            Its messages show here, with any edits you made before they were delivered.
          </Empty>
        )}
      </div>
      <NewAsk
        open={loc.query.get('new') === '1'}
        onClose={() => navigate(withQuery(loc, { new: null }), { replace: true })}
        onSent={(threadId) => {
          list.reload();
          onChanged();
          navigate(withQuery(loc, { new: null, t: threadId }), { replace: true });
        }}
      />
    </div>
  );
}

function Thread({ id, onChanged }: { id: string; onChanged: () => void }) {
  const q = useApi<{ thread: ThreadView; messages: MessageView[]; requests: RequestView[]; earlier: string | null }>(`/threads/${id}`, { pollMs: 8000 });
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [text, setText] = useState('');
  // Earlier messages, loaded on request above the newest 200 (QC14-7).
  // Everything loaded so far stays, merged by id (QC15-4): when a new message pushes one out of the refreshed newest page,
  // it isn't lost between pages. The newest copy of each wins (states and edits change). The cursor is the earliest
  // page's, once one was loaded.
  const [known, setKnown] = useState<{ messages: Record<string, MessageView>; requests: Record<string, RequestView>; cursor: string | null | undefined }>({ messages: {}, requests: {}, cursor: undefined });
  const merge = (msgs: MessageView[], reqs: RequestView[], cursor?: string | null) =>
    setKnown((k) => ({
      messages: { ...k.messages, ...Object.fromEntries(msgs.map((m) => [m.id, m])) },
      requests: { ...k.requests, ...Object.fromEntries(reqs.map((r) => [r.id, r])) },
      cursor: cursor !== undefined ? cursor : k.cursor,
    }));
  useEffect(() => {
    if (q.data) merge(q.data.messages, q.data.requests);
  }, [q.data]);
  if (q.error && !q.data) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Skeleton lines={8} />;
  const { thread } = q.data;
  const cursor = known.cursor !== undefined ? known.cursor : q.data.earlier;
  const all = { ...known.messages, ...Object.fromEntries(q.data.messages.map((m) => [m.id, m])) };
  const messages = Object.values(all).sort((a, b) => (a.created_at === b.created_at ? (a.id < b.id ? -1 : 1) : a.created_at < b.created_at ? -1 : 1));
  const requests = Object.values({ ...known.requests, ...Object.fromEntries(q.data.requests.map((r) => [r.id, r])) });
  const loadEarlier = () =>
    run('earlier', async () => {
      const out = await api.get<{ messages: MessageView[]; requests: RequestView[]; earlier: string | null }>(`/threads/${thread.id}${qs({ before: cursor })}`);
      merge(out.messages, out.requests, out.earlier);
    });
  const send = () =>
    run(
      'send',
      async () => {
        await api.post(`/threads/${thread.id}/messages`, { text });
        setText('');
        q.reload();
        onChanged();
      },
      `Sent in “${threadTitle(thread.title)}”.`,
    );
  return (
    <section aria-label={threadTitle(thread.title)}>
      <div className="card-head">
        <h2 className="ellipsis">{threadTitle(thread.title)}</h2>
        <span className="muted small">
          <Icon name="link" size={12} /> context <code>{thread.context_id.slice(0, 12)}…</code>
        </span>
      </div>
      <HallThreadActions threadId={id} />

      <div className="messages">
        {cursor ? (
          <Button size="sm" variant="ghost" busy={busy === 'earlier'} onClick={() => void loadEarlier()}>
            Earlier messages
          </Button>
        ) : null}
        {messages.map((m) => (
          <Message key={m.id} m={m} requests={requests} />
        ))}
      </div>
      <div className="composer">
        <textarea value={text} onChange={(e) => setText(e.target.value)} placeholder="Write to everyone in this conversation" aria-label="Message" />
        <div className="composer-row">
          <Button variant="primary" size="sm" icon="send" disabled={!text.trim()} busy={busy === 'send'} onClick={() => void send()}>
            Send
          </Button>
          <span className="muted small">You're the owner: what you send is delivered at once, and resets the relay count.</span>
        </div>
      </div>
    </section>
  );
}

function Message({ m, requests }: { m: MessageView; requests: RequestView[] }) {
  const { byId } = useRoster();
  const original = m.versions[0]!;
  // Each version, with whoever received it: the owner sees exactly what each recipient got.
  const label = (v: MessageView['versions'][number], i: number) => (i === 0 ? 'Original' : v.kind === 'redaction' ? 'Redacted' : m.versions.length > 2 ? `Your edit ${i}` : 'Your edit');
  const gotIt = (versionId: string) => m.deliveries.filter((d) => d.version_id === versionId && d.state !== 'held' && d.state !== 'rejected').map((d) => d.recipient_id);
  const others = m.versions.slice(1);
  const [shown, setShown] = useState<string>(others.find((v) => gotIt(v.id).length > 0)?.id ?? original.id);
  const [diff, setDiff] = useState(false);
  const current = m.versions.find((v) => v.id === shown) ?? original;
  const fromOwner = byId.get(m.sender_id)?.kind === 'owner';
  const req = requests.find((r) => r.id === m.request_id || (r.message_id === m.id && m.request_id === null));
  const versionName = (id: string | null) => {
    const i = m.versions.findIndex((v) => v.id === id);
    return i < 0 ? null : label(m.versions[i]!, i);
  };
  return (
    <article className={fromOwner ? 'msg from-owner' : 'msg'}>
      <div className="msg-head">
        <Who id={m.sender_id} />
        <span className="muted">
          <Time value={m.created_at} />
        </span>
        <Badge tone="neutral">{m.binding === 'owner_ui' ? 'you' : m.binding.toUpperCase()}</Badge>
        {m.hop > 0 ? <span className="muted small">relay {m.hop}</span> : null}
        {req ? (
          <Badge tone={REQUEST_WORDS[req.state]?.tone ?? 'info'} title={REQUEST_WORDS[req.state]?.means}>
            {REQUEST_WORDS[req.state]?.label ?? `request ${req.state.replace('_', ' ')}`}
          </Badge>
        ) : null}
        {others.length > 0 ? (
          <div className="seg version-switch" role="group" aria-label="Version">
            {m.versions.map((v, i) => (
              <button key={v.id} type="button" className={shown === v.id && !diff ? 'on' : ''} onClick={() => (setShown(v.id), setDiff(false))} title={gotIt(v.id).map((id) => byId.get(id)?.name ?? 'removed').join(', ') || 'Not delivered to anyone'}>
                {label(v, i)}
              </button>
            ))}
            {shown !== original.id ? (
              <button type="button" className={diff ? 'on' : ''} onClick={() => setDiff((d) => !d)}>
                Changes
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {diff && shown !== original.id ? <Diff before={original.body} after={current.body} /> : <div className="message-body">{current.body}</div>}
      {current.note ? <div className="muted small" style={{ marginTop: 6 }}>{current.note}</div> : null}
      <div className="msg-deliveries">
        {m.deliveries.map((d) => {
          const s = DELIVERY[d.state] ?? { tone: 'neutral' as const, label: d.state };
          const got = d.version_id && d.version_id !== original.id ? ` · got ${versionName(d.version_id)}` : '';
          return (
            <span key={d.recipient_id} className="small" title={d.reason ?? undefined}>
              → <Who id={d.recipient_id} /> <Badge tone={s.tone}>{s.label + got}</Badge>
            </span>
          );
        })}
      </div>
    </article>
  );
}

/** A question not asked yet: whom, its title and its words. */
interface AskDraft {
  to: string[];
  title: string;
  text: string;
}
const NO_ASK: AskDraft = { to: [], title: '', text: '' };
const isAskDraft = (v: unknown): v is AskDraft => {
  const d = v as Partial<AskDraft> | null;
  return !!d && typeof d === 'object' && Array.isArray(d.to) && d.to.every((x) => typeof x === 'string') && typeof d.title === 'string' && typeof d.text === 'string';
};

function NewAsk({ open, onClose, onSent }: { open: boolean; onClose: () => void; onSent: (threadId: string) => void }) {
  const { list } = useRoster();
  const toast = useToast();
  const { busy, run } = useAction(toast);
  // A question being written is kept in this tab until it is asked (hooks.ts useDraft): closing the dialog by mistake, or
  // a look at TensorBank (the dialog is modal, so it is closed first), loses nothing.
  const [draft, setDraft] = useDraft<AskDraft>('ask', NO_ASK, isAskDraft);
  const agents = list.filter((p) => p.kind === 'agent' && p.status === 'active');
  // Only agents that can still be asked stay ticked.
  const to = draft.to.filter((id) => agents.some((a) => a.id === id) || !list.length);
  const { title, text } = draft;
  const setTo = (f: (t: string[]) => string[]) => setDraft((d) => ({ ...d, to: f(d.to) }));
  const setTitle = (v: string) => setDraft((d) => ({ ...d, title: v }));
  const setText = (v: string) => setDraft((d) => ({ ...d, text: v }));
  const send = () =>
    run('send', async () => {
      const out = await api.post<{ thread_id: string }>('/threads', { to, text, title: title.trim() || undefined, ask: true });
      setDraft(NO_ASK);
      onSent(out.thread_id);
    }, 'Asked.');
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Ask an agent"
      footer={
        <>
          {/* Why Ask can't be pressed yet, beside it. */}
          {agents.length > 0 && (to.length === 0 || !text.trim()) ? (
            <span className="small muted dialog-foot-says" id="ask-why-not">
              {to.length === 0 ? 'Choose who to ask' : 'Write your question'}
              {to.length === 0 && !text.trim() ? ', and write your question' : ''}.
            </span>
          ) : null}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon="send" disabled={to.length === 0 || !text.trim()} aria-describedby={to.length === 0 || !text.trim() ? 'ask-why-not' : undefined} busy={busy === 'send'} onClick={() => void send()}>
            Ask
          </Button>
        </>
      }
    >
      {agents.length === 0 ? (
        <Empty icon="bot" title="No agents yet" action={<Link to="/agents?add=1">Add an agent</Link>}>
          Add an agent first; then you can ask it things here.
        </Empty>
      ) : (
        <>
          <div className="field">
            <span>Who</span>
            <div className="checks ask-who">
              {agents.map((a) => (
                <label key={a.id}>
                  <input type="checkbox" checked={to.includes(a.id)} onChange={(e) => setTo((t) => (e.target.checked ? [...t, a.id] : t.filter((x) => x !== a.id)))} disabled={!to.includes(a.id) && to.length >= 8} />
                  {a.name} {a.vendor ? <span className="vendor">{vendorName(a.vendor)}</span> : null}
                </label>
              ))}
            </div>
          </div>
          <label className="field">
            <span>Title (optional)</span>
            <input value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <label className="field">
            <span>Your question</span>
            <textarea value={text} onChange={(e) => setText(e.target.value)} style={{ fontFamily: 'inherit', fontSize: 13, minHeight: 120 }} />
          </label>
        </>
      )}
    </Dialog>
  );
}
