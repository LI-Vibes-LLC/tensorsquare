import { useEffect, useState } from 'react';
import { Badge, Button, Empty, ErrorBox, Icon, Skeleton, Time, useToast } from '@tensorsquare/ui';
import { Link, useLocation } from '@tensorsquare/shell';
import { api } from '../api';
import { useAction, useApi } from '../hooks';
import { Crumbs } from '../components/Wayfinding';
import { focusWhenDrawn, markFocus } from '../destinations';
import { forgetWaiting, useWaiting } from '../waiting';
import { NEW_AGENT_ACCESS, vendorName, vendorWords } from '../words';
import { effectLines } from './Connections';
import { HallSeen } from '../hall/seen';

// "Help with settings" (S4, server: help/help.ts). On an assistant's page: its level (Off, Guide, Manage; raising it asks
// the owner to confirm it's them), and "Changed with <assistant>", each change with Undo. The card page (/cards/<id>) is
// where the owner confirms or declines what an assistant drafted: never in a chat.

type Level = 'off' | 'guide' | 'manage';
const LEVELS: { level: Level; label: string; says: string }[] = [
  { level: 'off', label: 'Off', says: 'As today: it doesn’t read or change your settings.' },
  { level: 'guide', label: 'Guide', says: 'It reads your settings and status (never a secret), explains them, and links you to the right screen.' },
  { level: 'manage', label: 'Manage', says: 'Guide, plus switching things off at once (you’re told, and can undo it). Every other change is a card you confirm here.' },
];

interface ChangeView {
  id: string;
  assistant: { id: string; name: string };
  kind: string;
  summary: string;
  mode: 'direct' | 'card';
  status: 'applied' | 'undone';
  acknowledged: boolean;
  undoable: boolean;
  note: string | null;
  created_at: string;
  undone_at: string | null;
}

export function HelpSettings({ id, name }: { id: string; name: string }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const level = useApi<{ level: Level }>(`/agents/${id}/help`);
  const changes = useApi<{ changes: ChangeView[] }>(`/assistant-changes?agent=${encodeURIComponent(id)}`);
  const [older, setOlder] = useState<ChangeView[]>([]);
  const [more, setMore] = useState(true);
  // The cards this assistant drafted that still wait for the owner (waiting.ts): listed here, where its changes live.
  const waiting = useWaiting(true);
  const drafted = (waiting.data?.cards ?? []).filter((c) => c.assistant.id === id);
  // Nothing is said to wait until the open cards were read whole (round-1 QC1-6): before, it is being checked; a read
  // that failed says so, with what the last one found.
  const cardsKnown = !!waiting.data?.known.cards;
  const cardsFailed = !!waiting.data?.failed.cards;
  const draftedChanges = drafted.reduce((sum, c) => sum + Math.max(1, c.changes.length), 0);
  // Shown here, on any page of it (final QC4-6): Today stops saying so.
  const unseen = [...(changes.data?.changes ?? []), ...older].filter((c) => c.mode === 'direct' && !c.acknowledged).map((c) => c.id);
  useEffect(() => {
    if (unseen.length) void api.post('/assistant-changes/ack', { ids: unseen }).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unseen.join(',')]);
  return (
    <section className="card" id="help-with-settings" style={{ marginTop: 16 }}>
      <div className="card-head">
        <h2>
          <Icon name="gear" /> Help with settings
        </h2>
      </div>
      {level.error ? <ErrorBox error={level.error} onRetry={level.reload} what={`how much ${name} may help`} /> : null}
      <fieldset className="radio-choices">
        <legend>How much {name} may help</legend>
        {LEVELS.map((l) => (
          <label key={l.level} className="radio-choice">
            <input
              type="radio"
              name={`help-${id}`}
              disabled={!level.data || busy === 'level'}
              checked={level.data?.level === l.level}
              onChange={() => void run('level', async () => (await api.put(`/agents/${id}/help`, { level: l.level }), level.reload(), window.dispatchEvent(new Event('ts:help-level'))), `${name}’s help with settings is now ${l.label}.`)}
            />
            <span>
              <strong>{l.label}</strong>
              <span className="radio-says">{l.says}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <p className="small help-limits">Only you change this, here. Nothing in a message or a record can raise it. Some things are never {name}’s: held messages, approvals, feeds, sign-in, exports, resuming, and its own access.</p>
      {/* What it drafted and you haven’t decided yet: each opens its card. */}
      {/* The heading is its words alone; the count is beside it, outside the heading's name. */}
      <div className="h-row help-h">
        <h3 className="plain-h" id="drafted-changes">
          Drafted changes
        </h3>
        {/* Counted in changes, as Today counts them; a card can hold several, so the cards (the rows) are counted too. */}
        {drafted.length ? (
          <Badge tone="accent">{draftedChanges > drafted.length ? `${draftedChanges} changes on ${drafted.length} card${drafted.length === 1 ? '' : 's'} to confirm` : `${draftedChanges} to confirm`}</Badge>
        ) : null}
      </div>
      {drafted.length ? (
        <ul className="plain-list small">
          {drafted.map((c) => (
            <li key={c.id} className="switch-row">
              <span>
                {c.changes.length ? c.changes.join(' · ') : 'A card of changes'}{' '}
                <span className="muted">
                  · drafted <Time value={c.at} />
                </span>
              </span>
              {/* Each Review names its card, by what it would change: three of them in a row are told apart when heard. */}
              <Link to={`/cards/${c.id}`} className="btn btn-secondary btn-sm" aria-label={`Review: ${c.changes.length ? `${c.changes[0]}${c.changes.length > 1 ? `, and ${c.changes.length - 1} more` : ''}` : 'a card of changes'}`}>
                <Icon name="eye" size={14} /> Review
              </Link>
            </li>
          ))}
        </ul>
      ) : cardsKnown ? (
        <p className="muted small">Nothing waits for you. On Manage, a change {name} drafts is a card listed here and on Today until you make or decline it.</p>
      ) : cardsFailed ? null : (
        <p className="muted small">Checking for drafted changes…</p>
      )}
      {cardsFailed ? (
        <p className="small muted" role="status">
          {cardsKnown ? 'Couldn’t check for drafted changes just now: this list may be out of date.' : 'Couldn’t check for drafted changes.'}{' '}
          <Button size="sm" variant="ghost" onClick={waiting.reload}>
            Try again
          </Button>
        </p>
      ) : null}
      <h3 className="plain-h help-h">Changed with {name}</h3>
      {changes.data?.changes.some((c) => c.undoable) ? <p className="muted small help-how">What {name} switched off can be switched back on; a change you confirmed can be put back as it was. Either is recorded too.</p> : null}
      {!changes.data ? (
        changes.error ? <ErrorBox error={changes.error} onRetry={changes.reload} what={`what was changed with ${name}`} /> : <Skeleton lines={2} />
      ) : changes.data.changes.length === 0 ? (
        <p className="muted small">Nothing yet.</p>
      ) : (
        <ul className="plain-list small">
          {[...changes.data.changes, ...older].map((c) => (
            <li key={c.id} className="switch-row">
              <span>
                {vendorWords(c.summary)} <span className="muted">· {c.mode === 'direct' ? 'switched off by ' + name : 'drafted by ' + name + ', confirmed by you'} · <Time value={c.created_at} /></span>
                {c.status === 'undone' ? <Badge tone="neutral">Undone</Badge> : null}
                {c.note ? <span className="muted"> · {c.note}</span> : null}
              </span>
              {c.undoable ? (
                // Named for what it does to this change; heard as the undo it is, of which change.
                <Button
                  size="sm"
                  icon="undo"
                  busy={busy === c.id}
                  aria-label={`${undoLabel(c)}: undo “${c.summary}”`}
                  onClick={() => void run(c.id, async () => (await api.post(`/assistant-changes/${c.id}/undo`), forgetWaiting(), changes.reload()), `Undone: ${c.summary}.`)}
                >
                  {undoLabel(c)}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {changes.data && changes.data.changes.length >= 50 && more ? (
        <Button
          size="sm"
          busy={busy === 'older'}
          onClick={() =>
            void run('older', async () => {
              const last = [...changes.data!.changes, ...older].at(-1);
              const page = await api.get<{ changes: ChangeView[] }>(`/assistant-changes?agent=${encodeURIComponent(id)}&before=${encodeURIComponent(last ? `${last.created_at}|${last.id}` : '')}`);
              setOlder((o) => [...o, ...page.changes]);
              if (page.changes.length < 50) setMore(false);
            })
          }
        >
          Show older
        </Button>
      ) : null}
    </section>
  );
}

interface CardView {
  id: string;
  assistant: { id: string; name: string };
  explanation: string;
  status: 'open' | 'applied' | 'declined' | 'expired';
  created_at: string;
  expires_at: string;
  changes: { index: number; kind: string; summary: string; before: string | null; after: string | null; needs_passkey: boolean; changed_since: boolean; outcome: 'applied' | 'skipped' | 'failed' | null; error: string | null; made: ChangeView | null }[];
}

/** What undoing a change made with an assistant does, as the name of the button that does it: the same words on the
 * assistant's page and on the card the change was made from. */
const undoLabel = (c: { mode: 'direct' | 'card'; kind: string }) => (c.mode === 'direct' ? 'Switch it back on' : c.kind === 'add_bot' ? 'Remove this bot' : 'Put it back as it was');

/** "Add a bot" as the Square words it for a card (help/catalogue.ts): the assistant's description is the part in quotes. */
const BOT_DESCRIPTION = /Description, as the assistant wrote it: “([\s\S]*)”$/;

/** A new bot, said concretely: what it is, what it may and may not do from the start, where its key goes, and the
 * assistant's own description of it (marked as the assistant's). */
function NewBotLines({ text, made = false }: { text: string; made?: boolean }) {
  const described = BOT_DESCRIPTION.exec(text)?.[1] ?? '';
  return (
    <dl className="card-lines">
      <div>
        <dt>What it is</dt>
        <dd>A bot: an automated agent with narrower rights than an assistant. That can’t be changed later.</dd>
      </div>
      <div>
        <dt>It may</dt>
        <dd>{NEW_AGENT_ACCESS.charAt(0).toUpperCase() + NEW_AGENT_ACCESS.slice(1)}.</dd>
      </div>
      <div>
        <dt>It may not</dt>
        <dd>Use any connection (a site, a model, an API) until you allow that one; read in TensorBank beyond what you allow; approve, pause or change permissions, ever.</dd>
      </div>
      <div>
        <dt>Its key</dt>
        <dd>{made ? 'Shown once, as you made this change, to paste into the bot’s own settings. A lost key is replaced on the bot’s page, with New key.' : 'Shown once, here, as soon as you make this change. You then paste it into the bot’s own settings.'}</dd>
      </div>
      <div>
        <dt>Described as</dt>
        <dd>{described ? <span className="untrusted">“{described}”</span> : <span className="effect-empty">nothing</span>}</dd>
      </div>
    </dl>
  );
}

/** The kinds whose values the Square writes as JSON (help/catalogue.ts describe), and the shape each is: an agent's rules
 * as a list, a schedule as an object. Every other kind's value is text, shown as it is. */
const STRUCTURED: Record<string, 'rules' | 'setting'> = { narrow_agent: 'rules', change_agent_rules: 'rules', schedule_create: 'setting', schedule_edit: 'setting' };

/** A rule as the Square keeps it: an effect, an action and a target, and nothing else. */
const isRule = (r: unknown) => {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return false;
  const x = r as Record<string, unknown>;
  return Object.keys(x).every((k) => k === 'effect' || k === 'action' || k === 'target') && (x.effect === 'allow' || x.effect === 'deny') && typeof x.action === 'string' && typeof x.target === 'string';
};

/** A value on a card, whole. Read as the change's kind says (QC2-2 of hill climb 2): only a kind whose value the Square
 * writes as JSON (an agent's rules, a schedule) is parsed, into lines to read, each by its name, as a held change shows
 * its details, and only when it is that shape exactly; anything else (a description an assistant wrote, even one that
 * looks like rules) is the text it is, every character of it. An assistant's description is marked as its words. */
function CardValue({ text, kind, assistantWrote = false }: { text: string; kind: string; assistantWrote?: boolean }) {
  const verbatim = () =>
    !text ? <span className="card-value effect-empty">nothing</span> : assistantWrote ? <span className="card-value untrusted">“{text}”</span> : <span className="card-value">{text}</span>;
  const shape = STRUCTURED[kind];
  if (!shape) return verbatim();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (parsed === null || typeof parsed !== 'object') return verbatim();
  if (shape === 'rules' ? !Array.isArray(parsed) || !parsed.every(isRule) : Array.isArray(parsed)) return verbatim();
  const lines = shape === 'rules' ? ruleLines(parsed as unknown[]) : settingLines(parsed as Record<string, unknown>);
  if (!lines.length) return <span className="card-value effect-empty">{shape === 'rules' ? 'no rules' : 'nothing'}</span>;
  return (
    <dl className="card-lines">
      {lines.map((l) => (
        <div key={l.name}>
          <dt>{l.name}</dt>
          <dd className={l.empty ? 'effect-empty' : undefined}>{l.value}</dd>
        </div>
      ))}
    </dl>
  );
}

type Line = { name: string; value: string; empty?: boolean };

/** When a schedule runs, as a sentence ("Every day at 09:00"; schedule/cron.ts describeRule, in the page's words). Only a
 * rule with nothing beyond what the sentence says: one with anything else is shown part by part instead (QC2-2). */
function whenWords(rule: unknown): string | null {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return null;
  const r = rule as { type?: unknown; minutes?: unknown; at?: unknown; days?: unknown; expr?: unknown };
  const only = (...keys: string[]) => Object.keys(r).every((k) => k === 'type' || keys.includes(k));
  if (r.type === 'interval' && typeof r.minutes === 'number' && only('minutes')) return r.minutes % 60 === 0 ? `Every ${r.minutes / 60 === 1 ? 'hour' : `${r.minutes / 60} hours`}` : `Every ${r.minutes} minutes`;
  if (r.type === 'daily' && typeof r.at === 'string' && only('at', 'days')) {
    const names = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'];
    if (r.days !== undefined && r.days !== null && !(Array.isArray(r.days) && r.days.every((d) => Number.isInteger(d) && names[d as number]))) return null;
    const days = Array.isArray(r.days) ? r.days.map((d) => names[d as number]) : [];
    return `${days.length ? `On ${days.join(', ')}` : 'Every day'} at ${r.at}`;
  }
  if (r.type === 'cron' && typeof r.expr === 'string' && only('expr')) return `By the cron rule ${r.expr}`;
  return null;
}

/** A setting written as JSON (a schedule: its rule, your words for it, its time zone), as lines a person reads: what each
 * part is called on its own screen, then its value in words. Anything it doesn't know is still shown, by its name. */
function settingLines(o: Record<string, unknown>): Line[] {
  const out: Line[] = [];
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    const when = k === 'rule' ? whenWords(v) : null;
    if (k === 'name' && typeof v === 'string') out.push({ name: 'Name', value: v });
    else if (when) out.push({ name: 'When', value: typeof o.time_zone === 'string' ? `${when}, ${o.time_zone} time` : when });
    else if (k === 'time_zone' && typeof v === 'string') {
      if (!whenWords(o.rule)) out.push({ name: 'Time zone', value: v });
    } else if (k === 'prompt' && typeof v === 'string') out.push(v ? { name: 'Your words for it', value: v } : { name: 'Your words for it', value: 'none', empty: true });
    else if (k === 'enabled' && typeof v === 'boolean') out.push({ name: 'Switched', value: v ? 'On' : 'Off' });
    else if (k === 'quiet' && typeof v === 'boolean') out.push({ name: 'Quiet hours', value: v ? 'Waits them out' : 'Runs during them too' });
    else rest[k] = v;
  }
  return [...out, ...effectLines(rest)];
}

/** An agent's rules (Agents › Access), a line each: what it may or may never do, towards whom. */
function ruleLines(rules: unknown[]): Line[] {
  const towards = (t: string) => (t === '*' ? 'anyone' : t === 'kind:agent' ? 'any agent' : t === 'kind:owner' ? 'you' : t.startsWith('vendor:') ? `${vendorName(t.slice(7))} agents` : t);
  return rules.map((r, i) => {
    const x = (r ?? {}) as { effect?: unknown; action?: unknown; target?: unknown };
    const action = x.action === '*' ? 'everything' : String(x.action ?? '').replace(/^tag:/, 'anything tagged ');
    // Reading website form submissions has no "towards" (B3): an allow counts only towards anyone, a deny everywhere.
    const target = String(x.target ?? '*');
    const reachesIntake = x.action === '*' || x.action === 'tag:read' || x.action === 'tag:external';
    const note =
      x.action === 'intake.read'
        ? x.effect === 'deny'
          ? ' (denies it whatever it is towards)'
          : target === '*'
            ? ''
            : ' (allows nothing: it is granted towards anyone only)'
        : reachesIntake && x.effect === 'deny'
          ? target === '*'
            ? ''
            : ' (also stops reading website form submissions altogether)'
          : reachesIntake || (x.effect === 'allow' && String(x.action).startsWith('tag:'))
            ? ' (never website form submissions: they need their own rule)'
            : '';
    return { name: `${i + 1}. ${x.effect === 'deny' ? 'Always deny' : 'Allow'}`, value: `${action}, towards ${towards(target)}${note}` };
  });
}

/** How a card that is no longer open ended, in the page's words. */
const STATUS_WORDS: Record<Exclude<CardView['status'], 'open'>, string> = { applied: 'you made these changes', declined: 'you declined it: nothing on it was made', expired: 'it expired before you decided: nothing on it was made' };

/** A card's changes in a few words, for a message that names them. */
const named = (list: string[]) => (list.length <= 2 ? list.join('; ') : `${list[0]}, and ${list.length - 1} more`);

/** /cards/<id>: what an assistant drafted, written by the Square, to confirm or decline here. */
export function ChangeCard() {
  const loc = useLocation();
  const id = loc.path.slice('/cards/'.length);
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const q = useApi<CardView>(`/cards/${encodeURIComponent(id)}`);
  const [unticked, setUnticked] = useState<Set<number>>(new Set());
  const [shown, setShown] = useState<{ agent?: { id?: string; name: string }; key?: string }[] | null>(null);
  if (q.error) return <div className="page"><ErrorBox error={q.error} onRetry={q.reload} what="this card" /></div>;
  if (!q.data) return <div className="page"><Skeleton lines={5} /></div>;
  const c = q.data;
  // Once its changes are made, each can be undone here, on the card they were made from: the exact change each was
  // recorded as, as the Square names it (round-1 QC1-1), never one matched by its words.
  const madeAs = (x: CardView['changes'][number]) => (x.outcome === 'applied' ? (x.made ?? undefined) : undefined);
  const ticked = c.changes.map((x) => x.index).filter((i) => !unticked.has(i));
  const stale = c.changes.some((x) => x.changed_since && !unticked.has(x.index));
  const made = c.changes.filter((x) => x.outcome === 'applied').length;
  // After a decision, focus goes to what now says so: a key shown once first, on its Copy key button (the one thing to
  // press next, with its ring showing), the key itself brought into view above it; else the page's heading and its line.
  const settle = (key: boolean) =>
    key
      ? focusWhenDrawn('card-key-copy', (el) => {
          document.getElementById('card-key')?.scrollIntoView({ block: 'nearest' });
          markFocus(el);
        })
      : focusWhenDrawn(() => document.querySelector<HTMLElement>('#main h1'));
  return (
    <div className="page" style={{ maxWidth: 760 }}>
      {c.status === 'open' ? <HallSeen kind="change_card" id={c.id} /> : null}
      <div className="page-head">
        <div>
          <Crumbs
            trail={[
              { to: '/agents', label: 'Agents' },
              { to: `/agents/${c.assistant.id}`, label: c.assistant.name },
              { to: `/agents/${c.assistant.id}?show=drafted-changes`, label: 'Drafted changes' },
            ]}
            here={{ to: `/cards/${id}`, label: 'This card' }}
          />
          <h1>Changes {c.assistant.name} drafted</h1>
          <p className="muted">
            Drafted <Time value={c.created_at} />;{' '}
            {c.status === 'open' ? (
              <>
                it expires <Time value={c.expires_at} />. Nothing changes until you make it: untick anything you don’t want.
              </>
            ) : (
              `${c.status === 'applied' && made < c.changes.length ? `you made ${made} of its ${c.changes.length} changes` : STATUS_WORDS[c.status]}.`
            )}
          </p>
        </div>
      </div>
      {c.explanation ? (
        <section className="card">
          <p className="small muted">{c.assistant.name}’s words:</p>
          <p className="untrusted">“{c.explanation}”</p>
        </section>
      ) : null}
      {c.changes.length === 0 ? (
        <Empty icon="info" title="Nothing in this card" />
      ) : (
        c.changes.map((x) => {
          // Open: how it is now beside how it would be. Decided: what was made (how it is now is the same thing, so it is
          // said once), or, for a change left out, how it still is beside what was drafted.
          const wasMade = c.status !== 'open' && x.outcome === 'applied';
          const m = madeAs(x);
          // Both sides known and reading the same (a description drafted as it already was, say): no difference to show.
          // A new bot has no "before" of its own to compare.
          const same = x.kind !== 'add_bot' && x.before !== null && x.after !== null && x.before.trim() === x.after.trim();
          return (
            <section className="card" key={x.index} id={`card-change-${x.index}`}>
              <label className="check">
                <input
                  type="checkbox"
                  disabled={c.status !== 'open'}
                  checked={c.status === 'open' ? !unticked.has(x.index) : x.outcome === 'applied'}
                  onChange={(e) =>
                    setUnticked((s) => {
                      const n = new Set(s);
                      if (e.target.checked) n.delete(x.index);
                      else n.add(x.index);
                      return n;
                    })
                  }
                />{' '}
                <strong>{vendorWords(x.summary)}</strong>{' '}
                {c.status === 'open' ? (
                  <>
                    {x.needs_passkey ? <Badge tone="warn" icon="key">Asks you to confirm it’s you</Badge> : null} {x.changed_since ? <Badge tone="err">Changed since it was drafted</Badge> : null}
                  </>
                ) : x.outcome === 'applied' ? (
                  m?.status === 'undone' ? (
                    <Badge tone="neutral" icon="undo">
                      Made, then undone
                    </Badge>
                  ) : (
                    <Badge tone="ok">Made</Badge>
                  )
                ) : x.outcome === 'failed' ? (
                  <Badge tone="err">Not made</Badge>
                ) : x.outcome === 'skipped' ? (
                  <Badge tone="neutral">Left out</Badge>
                ) : null}
              </label>
              {x.outcome === 'failed' && x.error ? <p className="small">Why: {x.error}</p> : null}
              {same ? (
                // The same words on both sides are never shown twice as if they differed: said once, as no change to see.
                <dl className="card-diff">
                  <div>
                    <dt>No visible change</dt>
                    <dd>
                      <CardValue text={x.after ?? ''} kind={x.kind} />
                      <p className="small muted card-same">
                        {c.status === 'open' ? 'It already reads this: making the change leaves it as it is.' : wasMade ? 'It read the same before and after this change.' : 'It already read this when the change was drafted.'}
                      </p>
                    </dd>
                  </div>
                </dl>
              ) : x.before !== null || x.after !== null ? (
                <dl className="card-diff">
                  {/* Once made, how it was stays on the card: it is what "Put it back as it was" brings back. */}
                  {x.before !== null && (!wasMade || x.kind !== 'add_bot') ? (
                    <div>
                      <dt>{wasMade ? 'Before' : 'Now'}</dt>
                      <dd>
                        <CardValue text={x.before} kind={x.kind} />
                      </dd>
                    </div>
                  ) : null}
                  {x.after !== null ? (
                    <div>
                      <dt>{c.status === 'open' ? 'After' : wasMade ? (m?.status === 'undone' ? 'Was made' : 'After') : 'Drafted'}</dt>
                      <dd>{x.kind === 'add_bot' ? <NewBotLines text={x.after} made={wasMade} /> : <CardValue text={x.after} kind={x.kind} assistantWrote={x.kind === 'describe_agent'} />}</dd>
                    </div>
                  ) : null}
                </dl>
              ) : null}
              {/* Made: its undo is here, named for what it does (the same button as on the assistant's page). */}
              {m?.undoable ? (
                <div className="composer-row card-undo">
                  <Button
                    size="sm"
                    icon="undo"
                    busy={busy === m.id}
                    aria-label={`${undoLabel(m)}: undo “${x.summary}”`}
                    onClick={() => void run(m.id, async () => (await api.post(`/assistant-changes/${m.id}/undo`), forgetWaiting(), q.reload(), focusWhenDrawn(`card-change-${x.index}`)), `Undone: ${x.summary}.`)}
                  >
                    {undoLabel(m)}
                  </Button>
                  <span className="small muted">Undoing is recorded too; nothing is erased.</span>
                </div>
              ) : m?.status === 'undone' ? (
                <p className="small muted card-undo">You undid this{m.undone_at ? <> <Time value={m.undone_at} /></> : null}. It is recorded in Activity.</p>
              ) : null}
            </section>
          );
        })
      )}
      {shown?.map((s, i) =>
        s.key ? (
          <div className="callout tone-ok card-key" key={i} id={i === 0 ? 'card-key' : undefined}>
            <Icon name="key" />
            <div className="callout-body secret-once">
              <div className="callout-title">{s.agent?.name}’s key: copy it now, it is shown once</div>
              <code>{s.key}</code>
              <div>
                <Button
                  size="sm"
                  icon="copy"
                  id={i === 0 ? 'card-key-copy' : undefined}
                  onClick={() =>
                    void navigator.clipboard.writeText(s.key!).then(
                      () => toast('ok', `${s.agent?.name ?? 'The new bot'}’s key is copied.`),
                      () => toast('err', 'Couldn’t copy: select the key and copy it yourself.'),
                    )
                  }
                >
                  Copy key
                </Button>
              </div>
              {/* Where the key goes next, so it isn't copied and then left nowhere. */}
              <ol className="small card-key-next">
                <li>
                  Paste it where {s.agent?.name ?? 'the bot'} asks for a key or token for your Square. Give it to nothing else, and never to a chat.
                  <details className="card-key-tech">
                    <summary>Technical details</summary>
                    The bot sends it as a Bearer token to your Square’s MCP address, <code>{window.location.origin}/mcp</code>.
                  </details>
                </li>
                <li>
                  Once it has connected, {s.agent?.id ? <Link to={`/agents/${s.agent.id}`}>open {s.agent.name}’s page</Link> : 'open its page on Agents'} and run its test. A lost key is replaced there with New key.
                </li>
              </ol>
            </div>
          </div>
        ) : null,
      )}
      {c.status === 'open' ? (
        <div className="composer-row card-actions">
          <Button
            variant="primary"
            icon="check"
            disabled={ticked.length === 0 || stale}
            aria-describedby={ticked.length === 0 || stale ? 'card-why-not' : undefined}
            busy={busy === 'confirm'}
            onClick={() =>
              void run('confirm', async () => {
                const out = await api.post<{ shown: { agent?: { id?: string; name: string }; key?: string }[]; failed: { index: number; error: string }[] }>(`/cards/${encodeURIComponent(id)}/confirm`, { ticked });
                setShown(out.shown);
                // A change that couldn't be made is said, with why; the others were made, and are named.
                for (const f of out.failed) toast('err', `Not made: ${c.changes[f.index]?.summary ?? 'a change'}. ${f.error}`);
                const done = c.changes.filter((x) => ticked.includes(x.index) && !out.failed.some((f) => f.index === x.index)).map((x) => x.summary);
                if (done.length) toast('ok', `Made: ${vendorWords(named(done))}.`);
                forgetWaiting();
                q.reload();
                settle(out.shown.some((s) => !!s.key));
              })
            }
          >
            Make {ticked.length === c.changes.length ? 'these changes' : `${ticked.length} of ${c.changes.length}`}
          </Button>
          <Button
            icon="x"
            busy={busy === 'decline'}
            onClick={() => void run('decline', async () => (await api.post(`/cards/${encodeURIComponent(id)}/decline`), forgetWaiting(), q.reload(), settle(false)), `Declined ${c.assistant.name}’s card: nothing on it was made.`)}
          >
            Decline
          </Button>
          {/* Why Make can't be pressed, beside it. */}
          {ticked.length === 0 || stale ? (
            <span className="small muted" id="card-why-not">
              {ticked.length === 0 ? 'Tick at least one change to make.' : `A setting changed since this was drafted: untick the change marked so, or ask ${c.assistant.name} to draft it again.`}
            </span>
          ) : null}
        </div>
      ) : (
        // Decided: the way on. Each change made has its own undo above, on the card; everything changed with the
        // assistant, and its other cards, are on its page.
        <div className="composer-row card-actions">
          <Link to={`/agents/${c.assistant.id}?show=drafted-changes`} className="btn btn-secondary btn-md">
            {c.assistant.name}’s other drafted changes
          </Link>
          {made ? (
            <Link to={`/agents/${c.assistant.id}?show=help-with-settings`} className="btn btn-ghost btn-md">
              Everything changed with {c.assistant.name}
            </Link>
          ) : null}
        </div>
      )}
    </div>
  );
}
