import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation } from '@tensorsquare/shell';
import { Badge, Button, ErrorBox, Icon, PHONE_QUERY, Skeleton, Time, Tooltip, useMedia, useToast } from '@tensorsquare/ui';
import { api, ApiError, bankApi } from '../api';
import { HeldCard } from '../components/HeldCard';
import { NeedRow, type Need } from '../components/Signpost';
import { focusResult, focusWhenDrawn, reveal, signpostHref } from '../destinations';
import { HeldEffect } from './Connections';
import { isText, useAction, useApi, useDraft } from '../hooks';
import { googleOn } from '../features';
import { useRoster, Who } from '../roster';
import type { RequestView, TodayData } from '../types';
import { useWaiting } from '../waiting';

// Today (B24, TensorBank's Today as the Square takes it; ordered by urgency in the second hill climb):
// its heading with Ask an agent beside it, then what is on the page in three counts, each a jump ("9 need you · 8 to
// review · 4 good to know"), and one quiet line (the next step while setup is unfinished, with Hide; Schedules; Setup;
// on a phone it follows the groups, so the first approval shows on the first screen). Then the three groups:
//  - Needs you: what an agent, or someone asking to connect, can't go on without (the sidebar's count). What failed
//    first; the changes waiting (every detail of each in full, its raw arguments behind Show details), the held messages
//    (keys a, e and x) and the questions, each decided in place; then the credentials asked for, agents that say they
//    need you, requests to connect and anything about the account, each a signpost to where it is dealt with.
//  - To review: yours to confirm or read, with no agent held up meanwhile. The cards an assistant drafted, feed items
//    waiting to be published, hand-offs handed back, what an assistant switched off, TensorBank's saves to confirm and
//    commitments falling due.
//  - Good to know: notices that ask nothing (an agent added at sign-in, changes that can still be undone, TensorBank's
//    own notes about backups and checks), quieter.
// Every count is said once (the ten fixes after hill climb 2, fix 6): the three at the top are the groups' counts, so no
// group's heading repeats its own; Needs you's kinds are counted by its lanes' headings ("Held messages 4"), and To
// review, whose rows have no lanes, says its kinds in one line under its heading ("4 drafted changes on 3 cards · 3 feed
// items"), each a jump to the first of its kind. Held messages show their first three in full, with "Show all N" to open
// the rest in place. On a phone a long group shows its first rows and "Show all", and the next step of setup is one row
// under the three counts. Each item says where it is dealt with and opens that exact place. After a decision made here,
// focus goes to what takes its place. Then how the Square is doing, compact: its verdict counts the warnings shown under
// Good to know too, so the two never disagree.

/** TensorBank's Today, as much of it as the Square shows: what needs the owner there (through the Square's /bank/api). */
interface BankToday {
  attention: { level: 'error' | 'warn' | 'info'; title: string; detail: string; href: string }[];
  work: { pending: number };
  /** Records written by AI and agents still to be confirmed (its Review). */
  review?: { total: number };
  /** Open commitments due within a week, overdue first. */
  commitments?: { due: { id: string; text: string }[] };
}

/** The Bank's alerts about its own sign-in (recovery codes): a Bank in a Square has no account of its own (the owner's is
 * the Square's, Settings), so they never apply (QC76-5). */
const BANK_ACCOUNT = /^\/settings\?(?:.*&)?show=Account(?:&|$)/;

/** Where the Bank's risks are dealt with (its Today's rankNeeds): backups and checks, then its account. */
const BANK_RISKS = ['/operations?tab=restore', '/operations?tab=system', '/settings'];

/** The Bank's items by weight, as its own Today ranks them: failures, AI work waiting, risks, review, then the rest. */
function rankBank(items: BankToday['attention']): BankToday['attention'] {
  const weight = (a: BankToday['attention'][number]) =>
    a.level === 'error' ? 0 : a.href.startsWith('/operations?tab=queue') ? 1 : BANK_RISKS.some((p) => a.href.startsWith(p)) ? 2 : a.href.startsWith('/review') ? 3 : 4;
  return items.map((a, i) => ({ a, i, w: weight(a) })).sort((x, y) => x.w - y.w || x.i - y.i).map((x) => x.a);
}

/**
 * TensorBank's alerts, checked when Today opens and every minute after while it is shown. Never in Today's way: a Square
 * without a Bank (its API answers 404, as Setup reads it) says so in one quiet line; a Bank that doesn't answer is one
 * warning ("Couldn't check TensorBank") with Retry.
 */
function useBankToday(): { data: BankToday | undefined; none: boolean; failed: string | null; retry: () => void } {
  // The window the Bank reports on doesn't matter for its alerts; fixed once, so the request settles.
  const since = useMemo(() => new Date(Date.now() - 86400_000).toISOString(), []);
  const [data, setData] = useState<BankToday>();
  const [none, setNone] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const seq = useRef(0);
  const load = useCallback(() => {
    const mine = ++seq.current;
    bankApi
      .get<BankToday>(`/today?since=${encodeURIComponent(since)}`)
      .then((d) => {
        if (mine !== seq.current) return;
        setData(d);
        setNone(false);
        setFailed(null);
      })
      .catch((e: unknown) => {
        if (mine !== seq.current) return;
        setData(undefined);
        const missing = e instanceof ApiError && e.status === 404;
        setNone(missing);
        setFailed(missing ? null : e instanceof ApiError ? e.message : String(e));
      });
  }, [since]);
  useEffect(() => {
    load();
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') load();
    }, 60_000);
    return () => {
      clearInterval(t);
      seq.current++;
    };
  }, [load]);
  return { data, none, failed, retry: load };
}

// A witness checks every 15 minutes; two hours without a check is worth saying (one can stop quietly).
const WITNESS_STALE_MS = 2 * 3_600_000;

/** What failed or is at risk in the Square itself, first in Needs you. */
function failures(d: TodayData): Need[] {
  const out: Need[] = [];
  const c = d.custody;
  if (c.lag_exceeded) out.push({ key: 'custody', level: 'error', title: 'History is behind its custodian', detail: 'New messages wait until it catches up.', href: '/activity?show=verify' });
  if (c.unlogged_controls > 0) out.push({ key: 'unlogged', level: 'error', title: `${c.unlogged_controls} emergency control${c.unlogged_controls === 1 ? '' : 's'} not written to history`, detail: 'They took effect, but history couldn’t record them.', href: '/activity' });
  if (d.worker.state === 'stopped') out.push({ key: 'worker', level: 'error', title: 'Background work has stopped', detail: 'Deliveries to agents, custody and backups wait until it runs again.', href: '/settings?show=system' });
  else if (d.worker.state === 'erroring') out.push({ key: 'worker', level: 'warn', title: 'Background work is failing', detail: d.worker.loops.filter((l) => l.state === 'erroring').map((l) => l.loop.replace(/^task:/, '')).join(', ') || 'Some of it is failing.', href: '/settings?show=system' });
  if (c.witness?.problems) out.push({ key: 'witness', level: 'error', title: 'Your PC’s copy differs from this server', detail: `${c.witness.problems} difference(s): see ALERTS.txt on your PC.`, href: '/?show=health' });
  else if (c.witness && Date.now() - Date.parse(c.witness.at) > WITNESS_STALE_MS) out.push({ key: 'witness', level: 'warn', title: 'Your PC hasn’t checked its copy lately', detail: <>Last checked <Time value={c.witness.at} />: is the PC on? Its witness.log says why.</>, href: '/?show=health' });
  return out;
}

/** What a group holds, by kind: how many, in a word or two, and the id of the first of its kind (where the jump lands). */
interface Jump {
  anchor: string;
  n: number;
  one: string;
  many: string;
  /** Its shorter words, on a phone, where each kind is a pill ("4 held"; the lane it jumps to has the full name). */
  short?: [one: string, many: string];
  /** Said after the count where the rows are fewer than what they hold ("4 drafted changes on 3 cards"). */
  on?: string;
}

/** A command the Bank's own notice tells the owner to run ("Run "tensorbank backup:run" for one now."): left out here,
 * where the notice opens the place that does it. */
const plainDetail = (s: string) => s.replace(/\s*Run\s+["“][^"”]*["”][^.]*\./g, '').trim();

/** As many rows of a long group as a phone shows before "Show N more". */
const PHONE_ROWS = { review: 4, know: 2 };
/** On wide screens Good to know shows this many first. (To review shows one row of each kind first: see reviewOrdered.) */
const WIDE_KNOW_ROWS = 3;
/** Held messages shown in full at once; the next ones take their place as these are decided (hill climb 2, c5), or all
 * of them show in place once asked for ("Show all N"). */
const HELD_SHOWN = 3;
/** A row's kind, from its key ("card:…", "feed:…", "handoff:…"). */
const kindOf = (n: { key: string }) => n.key.split(':')[0]!;
/** How many rows a group shows first: `limit`, unless that would fold away a single row (a button for one row saves nothing). */
const foldAt = (total: number, limit: number) => (total - limit >= 2 ? limit : total);

export function Today({ onChanged }: { onChanged: () => void }) {
  const q = useApi<TodayData>('/today', { pollMs: 8000 });
  const bank = useBankToday();
  // The open cards, the feeds by name and what can still be undone (waiting.ts): read as Today opens, then every minute.
  const waiting = useWaiting(true, 60_000);
  const d = q.data;
  const w = waiting.data;
  const phone = useMedia(PHONE_QUERY);
  // After a decision made in a lane, focus goes to what takes the item's place once Today has reloaded: the next of its
  // lane (the last, if it was the last one), or Needs you's heading once the lane is empty.
  // Only while focus is still the decision's own (QC4-1): on the decided card (or in it), or nowhere (the card, or its
  // pressed button, went). Focus the owner moved elsewhere meanwhile (an answer being typed, while a slow approval or the
  // reload after it was on its way) stays there: a key meant for that field never lands on the next card ("a" approves).
  const after = useRef<{ lane: string; index: number; card: Element | null; moved: boolean; stop: () => void } | null>(null);
  const ours = (card: Element | null) => {
    const at = document.activeElement;
    return !at || at === document.body || at === document.documentElement || (!!card && card.contains(at));
  };
  const forget = () => {
    after.current?.stop();
    after.current = null;
  };
  const done = (lane?: string, index = 0) => {
    forget();
    const card = lane ? (document.querySelectorAll(`#${lane} > article`)[index] ?? null) : null;
    if (lane && ours(card)) {
      // From now until Today has reloaded, focus taken (or a press) anywhere but the decided card is the owner moving on.
      const elsewhere = (e: Event) => {
        if (!(e.target instanceof Node) || !card?.contains(e.target)) a.moved = true;
      };
      const a = {
        lane,
        index,
        card,
        moved: false,
        stop: () => {
          document.removeEventListener('focusin', elsewhere, true);
          document.removeEventListener('pointerdown', elsewhere, true);
        },
      };
      document.addEventListener('focusin', elsewhere, true);
      document.addEventListener('pointerdown', elsewhere, true);
      after.current = a;
    }
    q.reload();
    onChanged();
  };
  useEffect(() => forget, []);
  useEffect(() => {
    const a = after.current;
    if (!a || !d) return;
    forget();
    if (a.moved || !ours(a.card)) return;
    const items = Array.from(document.querySelectorAll<HTMLElement>(`#${a.lane} > article`));
    focusResult(items[Math.min(a.index, items.length - 1)] ?? 'needs-you');
  }, [d]);
  // A long group: its first rows, then "Show N more" (a jump to a row further down opens it first; so does a link to
  // one, ?show=).
  const [allReview, setAllReview] = useState(false);
  const [allKnow, setAllKnow] = useState(false);
  // Held messages: the first three, or every one the Square listed, opened in place.
  const [allHeld, setAllHeld] = useState(false);
  const show = useLocation().query.get('show');
  useEffect(() => {
    if (!show) return;
    setAllReview(true);
    setAllKnow(true);
  }, [show]);

  // Needs you, after its lanes: what else an agent, or someone asking to connect, can't go on without.
  const need: Need[] = [];
  // To review: yours to confirm or read; no agent is held up meanwhile.
  const review: Need[] = [];
  // Good to know: notices that ask nothing.
  const know: Need[] = [];
  // To review, by kind, in its order.
  const reviewJumps: Jump[] = [];
  const fails = d ? failures(d) : [];
  if (d) {
    for (const [i, r] of d.secret_requests.entries())
      need.push({ key: `secret:${r.id}`, anchor: i === 0 ? 'credentials' : undefined, level: 'warn', title: `${r.requested_by_name} needs ${r.label.toLowerCase()} for ${r.connection_name}`, detail: r.why ? <span className="untrusted">“{r.why}”</span> : 'Enter it on the connection: it goes straight into the vault.', href: `/connections?show=connection-${r.connection_id}` });
    // Agents that say they need you (S5): their own claim, beside held items.
    for (const [i, s] of (d.agent_needs_you ?? []).entries())
      need.push({ key: `needs-you:${s.agent.id}`, anchor: i === 0 ? 'agents-need-you' : undefined, level: 'info', title: `${s.agent.name} says it needs you`, detail: s.note ? <span className="untrusted">“{s.note}”</span> : 'It didn’t say why.', href: s.link ?? `/agents/${s.agent.id}` });
    if (d.connect_requests)
      need.push({ key: 'connect', anchor: 'connect-requests', level: 'warn', title: `${d.connect_requests} request${d.connect_requests === 1 ? '' : 's'} to connect`, detail: 'Agents you don’t know yet: they get nothing until you approve.', href: '/invites?tab=requests&show=waiting-request' });
    // Account recovery (S1): the operator's reset link, waiting or used, until the owner cancels it or dismisses it.
    if (d.account?.reset_link)
      need.push({ key: 'reset-link', anchor: 'account', level: 'error', title: 'Your operator issued a reset link for your account', detail: 'Whoever uses it sets a new password and authenticator. If you didn’t ask for it, cancel it.', href: '/settings?show=account' });
    if (d.account?.reset_at)
      need.push({ key: 'reset-done', anchor: d.account.reset_link ? undefined : 'account', level: 'warn', title: 'Your account was reset by your operator', detail: <>On <Time value={d.account.reset_at} abs />. Your passkeys were removed: add them again.</>, href: '/settings?show=account' });

    // Help with settings (S4): each card an assistant drafted, until the owner makes or declines its changes on it.
    for (const [i, c] of (w?.cards ?? []).entries()) {
      const n = c.changes.length;
      review.push({
        key: `card:${c.id}`,
        anchor: i === 0 ? 'cards' : undefined,
        level: 'info',
        // Named for what it would change, so cards are told apart at a glance; the rest of a longer card under it.
        title: n ? `${c.assistant.name} drafted ${n === 1 ? 'a change' : `${n} changes`} to confirm: ${c.changes[0]}${n > 1 ? `, and ${n - 1} more` : ''}` : `${c.assistant.name} drafted changes for you to confirm`,
        detail: (
          <>
            {n > 1 ? `Also: ${c.changes.slice(1).join(' · ')}. ` : null}Drafted <Time value={c.at} />. Nothing changes until you make it on the card.
          </>
        ),
        href: `/cards/${c.id}`,
        go: { at: ['Agents', c.assistant.name], place: 'Drafted changes' },
      });
    }
    // Counted in changes, as its rows say them ("drafted 2 changes"): a card not read yet counts as one. Where a card
    // holds several, the count says how many cards (rows) they are on, so it never reads as a row short.
    if (w?.cards.length) {
      const changes = w.cards.reduce((sum, c) => sum + Math.max(1, c.changes.length), 0);
      reviewJumps.push({ anchor: 'cards', n: changes, one: 'drafted change', many: 'drafted changes', on: changes > w.cards.length ? `on ${w.cards.length} card${w.cards.length === 1 ? '' : 's'}` : undefined });
    }
    // Public Feeds (S0): versions to review or blocked, and feeds TensorBank couldn't be read for. Each feed that has any
    // opens at its own records; until the feeds are read by name (or if they can't be), one row opens Publish.
    const fd = d.feeds;
    const words = (waits: number, blocked: number, unread: number | boolean) =>
      [waits ? `${waits} waiting for your review` : '', blocked ? `${blocked} blocked by a rule` : '', unread ? (unread === true ? 'TensorBank couldn’t be read' : `${unread} feed${unread === 1 ? '' : 's'} couldn’t read TensorBank`) : ''].filter(Boolean);
    const named = (w?.feeds ?? []).filter((f) => f.waiting + f.blocked > 0 || f.unread);
    if (fd && fd.waiting + fd.blocked + fd.errors > 0) {
      if (named.length)
        for (const [i, f] of named.entries()) {
          const [first, ...rest] = words(f.waiting, f.blocked, f.unread);
          review.push({
            key: `feed:${f.id}`,
            anchor: i === 0 ? 'feeds' : undefined,
            level: f.blocked || f.unread ? 'warn' : 'info',
            title: `Public feeds: ${first} in ${f.slug}`,
            detail: `${rest.length ? `${rest.join(' · ')}. ` : ''}${f.waiting ? 'Preview each and publish it there: confirming a record in TensorBank doesn’t publish it.' : 'Its records say why.'}`,
            href: `/publish/${f.id}`,
            go: { at: ['Other Squares', 'Publish'], place: f.slug },
          });
        }
      else review.push({ key: 'feeds', anchor: 'feeds', level: fd.blocked || fd.errors ? 'warn' : 'info', title: 'Public feeds', detail: `${words(fd.waiting, fd.blocked, fd.errors).join(' · ')}.`, href: '/publish' });
      const items = fd.waiting + fd.blocked;
      reviewJumps.push(items ? { anchor: 'feeds', n: items, one: 'feed item', many: 'feed items' } : { anchor: 'feeds', n: fd.errors, one: 'feed unread', many: 'feeds unread' });
    }
    // Hand-offs handed back (S6), until the owner opens them.
    const back = d.handoffs_returned ?? [];
    for (const [i, x] of back.entries())
      review.push({ key: `handoff:${x.message_id}`, anchor: i === 0 ? 'handoffs' : undefined, level: 'info', title: `${x.to?.name ?? 'An agent'} handed back: ${x.goal || 'a hand-off'}`, detail: <>To {x.from.name}{x.returned_at ? <>, <Time value={x.returned_at} /></> : null}. Its page has what came back.</>, href: `/handoffs/${x.message_id}` });
    if (back.length) reviewJumps.push({ anchor: 'handoffs', n: back.length, one: 'hand-off back', many: 'hand-offs back', short: ['hand-off', 'hand-offs'] });
    // TensorHall (H2): its weekly health check, one line until the owner opens it.
    const hallReport = d.hall?.report;
    if (hallReport)
      review.push({ key: `hall-report:${hallReport.id}`, level: hallReport.act ? 'warn' : 'info', title: 'TensorHall’s weekly health check is ready', detail: hallReport.act ? `${hallReport.act} thing${hallReport.act === 1 ? '' : 's'} to act on, ${hallReport.watch} to watch. It has how the week went, in numbers.` : 'How your agents worked together this week, in numbers.', href: `/hall/reports/${hallReport.id}` });
    // TensorHall's one link (A4): after the first hand-off between the owner's agents, until the Hall is opened.
    if (d.hall_first_handoff)
      know.push({ key: 'hall-first-handoff', level: 'info', title: 'Your agents made their first hand-off', detail: 'TensorHall shows how they work together: who asks whom, how long answers take, and what waits for you. Numbers only, never what anyone says.', href: '/hall', go: { at: ['TensorHall'], place: 'Overview' } });
    // TensorHall's plans (H3): a loop stopped at its cap or paused itself, a trust ladder stepped down (to review); a rung
    // on offer (good to know). Each until the owner says "Got it" on the plan's page.
    const hallLines = d.hall_shape ?? [];
    const firstWarn = hallLines.findIndex((x) => x.level === 'warn');
    for (const [i, x] of hallLines.entries()) (x.level === 'warn' ? review : know).push({ key: x.key, anchor: i === firstWarn ? 'hall-plans' : undefined, level: x.level, title: x.title, detail: x.detail, href: x.href, go: { at: ['TensorHall', 'Plans'], place: 'The plan' } });
    const hallReview = hallLines.filter((x) => x.level === 'warn').length;
    if (hallReview) reviewJumps.push({ anchor: 'hall-plans', n: hallReview, one: 'plan note', many: 'plan notes' });
    // Help with settings (S4): what an assistant switched off, at once, until the owner has seen it on its page. The
    // signpost names the place it opens: that assistant's "Changed with", where Undo is.
    const offs = d.assistant_switch_offs ?? [];
    for (const [i, c] of offs.entries())
      review.push({
        key: `switch-off:${c.id}`,
        anchor: i === 0 ? 'switch-offs' : undefined,
        level: 'warn',
        title: /^Switch off /.test(c.summary) ? `${c.assistant.name} switched off ${c.summary.replace(/^Switch off /, '')}` : `${c.assistant.name} switched something off: ${c.summary}`,
        detail: <>With help from your settings, <Time value={c.created_at} />. Keep it, or switch it back on there.</>,
        href: `/agents/${c.assistant.id}?show=help-with-settings`,
        go: { at: ['Agents', c.assistant.name], place: `Changed with ${c.assistant.name}` },
      });
    if (offs.length) reviewJumps.push({ anchor: 'switch-offs', n: offs.length, one: 'switch-off', many: 'switch-offs' });

    // Agents made on the app sign-in page (S2): said here until the owner has seen them (Agents, Sign-in for apps).
    for (const [i, m] of (d.signin_new ?? []).entries())
      know.push({ key: `signin-new:${m.id}`, anchor: i === 0 ? 'signin-new' : undefined, level: 'info', title: `${m.name} was added as ${m.role === 'assistant' ? 'an assistant' : 'a bot'}`, detail: <>On the sign-in page, for {m.app}, <Time value={m.at} />.</>, href: '/agents?show=app-sign-in' });
    // Changes by agents (S7): how many of the recent ones Undo is still offered for (the count that page shows), and where.
    if (w?.undoable)
      know.push({ key: 'undoable', anchor: 'changes-by-agents', level: 'info', title: `${w.undoable} recent change${w.undoable === 1 ? '' : 's'} by your agents can still be undone`, detail: 'Each is listed first there, with the way to undo it beside it. Undoing is recorded; nothing is erased.', href: '/changes' });
  }
  if (bank.data) {
    const items = [
      ...(bank.data.work.pending
        ? [{ level: 'info' as const, title: `${bank.data.work.pending} AI work item${bank.data.work.pending === 1 ? '' : 's'} waiting in TensorBank`, detail: 'Its workers pick them up on their next run, or when a trigger wakes them.', href: '/operations?tab=queue' }]
        : []),
      // Its review alerts name parts of its queue (AI-written; one agent's, only once it is long): left out for the whole
      // queue below, so nothing waiting is hidden and nothing is counted twice (QC77-1).
      // Google off (N2, QC6-3): an alert a migrated Bank kept about Google ("needs signing in again") isn't shown.
      ...bank.data.attention.filter((a) => !BANK_ACCOUNT.test(a.href) && !a.href.startsWith('/review') && (googleOn() || !/google/i.test(`${a.title} ${a.href}`))),
      // What its own Today showed beside its alerts (QC76-3): its whole review queue as one row, and commitments falling
      // due. A part its alerts warned about keeps the row a warning.
      ...(bank.data.review?.total
        ? [{ level: bank.data.attention.some((a) => a.href.startsWith('/review') && a.level !== 'info') ? ('warn' as const) : ('info' as const), title: `${bank.data.review.total} save${bank.data.review.total === 1 ? '' : 's'} to confirm in TensorBank`, detail: 'Written by AI or by your agents: they count as unreviewed until you confirm them.', href: '/review' }]
        : []),
      ...(bank.data.commitments?.due.length
        ? [{ level: 'warn' as const, title: `${bank.data.commitments.due.length} commitment${bank.data.commitments.due.length === 1 ? '' : 's'} due this week`, detail: bank.data.commitments.due.slice(0, 2).map((c) => c.text).join(' · '), href: '/commitments' }]
        : []),
    ];
    // TensorBank's own: what failed there with the Square's failures; its saves to confirm and commitments to review;
    // the rest (AI work waiting, backups and checks, its notices) good to know. The first of them is where
    // ?show=tensorbank lands.
    let first = true;
    for (const a of rankBank(items)) {
      const toReview = a.level !== 'error' && (a.href.startsWith('/review') || a.href.startsWith('/commitments'));
      const anchor = first ? 'tensorbank' : toReview ? (a.href.startsWith('/review') ? 'bank-review' : 'bank-commitments') : undefined;
      const n: Need = { key: `bank:${a.title}`, level: a.level, title: a.title, detail: plainDetail(a.detail), href: signpostHref(a, true), anchor };
      first = false;
      if (a.level === 'error') fails.push(n);
      else if (toReview) {
        review.push(n);
        if (a.href.startsWith('/review')) reviewJumps.push({ anchor: anchor!, n: bank.data.review?.total ?? 1, one: 'save to confirm', many: 'saves to confirm', short: ['save', 'saves'] });
        else reviewJumps.push({ anchor: anchor!, n: bank.data.commitments?.due.length ?? 1, one: 'commitment due', many: 'commitments due', short: ['commitment', 'commitments'] });
      } else know.push(n);
    }
  }
  const questions = d ? d.owner_requests.length + d.input_needed.length : 0;
  // Every held message, as the server counts them (QC1-12): the list it sends holds only the first of them (25).
  const heldTotal = d ? Math.max(d.held, d.held_items.length) : 0;
  const needs = d ? fails.length + d.held_effects.length + heldTotal + questions + need.length : 0;
  // What waits in the places S0-S8 added that couldn't be read (round-1 QC1-6): said, so a missing row isn't taken for nothing.
  const waitFailed = !!w && (w.failed.cards || w.failed.feeds || w.failed.undoable);
  const notes = know.length + (bank.failed ? 1 : 0) + (waitFailed ? 1 : 0);
  // To review is counted in the things to review (4 drafted changes, 3 feed items, 8 saves), the unit its line of kinds
  // counts in: the count at its heading is the sum of that line. A row can stand for several ("8 saves to confirm").
  const reviews = review.length ? reviewJumps.reduce((sum, j) => sum + j.n, 0) || review.length : 0;
  // Needs you has no line of its kinds: each lane's heading counts its own ("Held messages 4"), once.
  // The warnings shown under Good to know, by name: Health's verdict counts them, so it never says "Nothing wrong" over
  // a warning two cards up.
  const toCheck = [...know.filter((n) => n.level === 'warn').map((n) => n.title), ...(bank.failed ? ['Couldn’t check TensorBank'] : []), ...(waitFailed ? ['Couldn’t check everything that waits for you'] : [])];
  // To review opens with one row of each kind (a card, a feed, a hand-off back, a switch-off, TensorBank's saves), in the
  // group's order, so its first rows show everything there is to review; more of a kind follow under "Show N more".
  const firsts = review.filter((n, i) => review.findIndex((m) => kindOf(m) === kindOf(n)) === i);
  const reviewOrdered = [...firsts, ...review.filter((n) => !firsts.includes(n))];
  const reviewShown = allReview ? reviewOrdered : reviewOrdered.slice(0, phone ? PHONE_ROWS.review : foldAt(review.length, Math.max(3, firsts.length)));
  const knowShown = allKnow ? know : know.slice(0, phone ? PHONE_ROWS.know : foldAt(know.length, WIDE_KNOW_ROWS));
  // Held messages: the first few in full; the rest are counted under them and move up as these are decided, or are all
  // opened in place ("Show all N").
  const heldShown = d ? (allHeld ? d.held_items : d.held_items.slice(0, HELD_SHOWN)) : [];
  // Folds the opened held messages back to the first three: shown whenever more than three are open (QC4-7), whether or
  // not more are held beyond the ones the Square listed.
  const showFirst = (
    <button
      type="button"
      className="group-more lane-more-all"
      aria-expanded={true}
      onClick={() => {
        setAllHeld(false);
        focusResult('held-messages-h');
      }}
    >
      Show the first {HELD_SHOWN}
      <Icon name="chevron" size={13} className="nav-caret open" />
    </button>
  );
  // A jump to a row further down a long group opens the group first, then lands on the row.
  const jumpTo = (anchor: string) => {
    setAllReview(true);
    setAllKnow(true);
    reveal(anchor);
  };
  // The page in three counts, in its order: each a jump to its group.
  const groups = [
    { anchor: 'needs-you', n: needs, words: needs === 1 ? 'needs you' : 'need you', tone: 'warn' },
    { anchor: 'to-review', n: reviews, words: 'to review', tone: 'accent' },
    { anchor: 'good-to-know', n: notes, words: 'good to know', tone: 'neutral' },
  ].filter((g) => g.n > 0);
  // On a phone, while something waits, only the next step of setup stays under the counts (one row); Schedules and Setup
  // follow the groups, so the first approval is in view on the first screen.
  const lineLast = phone && needs + review.length + notes > 0;
  /** What a group holds by kind, under its heading: each a jump to the first of its kind. */
  const jumps = (label: string, list: Jump[]) =>
    list.length > 1 ? (
      <ul className="group-jumps small" aria-label={label}>
        {list.map((j) => (
          <li key={j.anchor}>
            <a
              href={`#${j.anchor}`}
              // A pill's shorter words are for the eye; it is still heard by its full name.
              aria-label={phone && j.short ? `${j.n} ${j.n === 1 ? j.one : j.many}${j.on ? ` ${j.on}` : ''}` : undefined}
              onClick={(e) => {
                e.preventDefault();
                jumpTo(j.anchor);
              }}
            >
              <strong>{j.n}</strong> {phone && j.short ? (j.n === 1 ? j.short[0] : j.short[1]) : j.n === 1 ? j.one : j.many}
              {j.on ? ` ${j.on}` : null}
            </a>
          </li>
        ))}
      </ul>
    ) : null;
  /** A long group's "Show N more": opens the rest, and focus goes to the first row it added. */
  const showAll = (id: string, total: number, shown: number, open: () => void) =>
    total > shown ? (
      <button
        type="button"
        className="group-more"
        aria-expanded={false}
        onClick={() => {
          open();
          focusWhenDrawn(() => document.querySelectorAll<HTMLElement>(`#${id} > li a.attn-link`)[shown]);
        }}
      >
        Show {total - shown} more
        <Icon name="chevron" size={13} className="nav-caret" />
      </button>
    ) : null;

  return (
    <div className={needs ? 'page today today-busy' : 'page today'}>
      <header className="page-head">
        <div>
          <h1>Today</h1>
          <p className="muted">What your agents are waiting on you for, and how your Square is doing.</p>
        </div>
        <Link to="/conversations?new=1" className="btn btn-primary btn-md">
          <Icon name="send" size={15} /> Ask an agent
        </Link>
      </header>
      {q.error && !d ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
      {/* A refresh that fails keeps what last loaded on screen, said to be possibly out of date, with Retry (QC79-3):
          never an old "Nothing needs you" shown as if current. */}
      {q.error && d ? (
        <div className="card today-stale" role="alert">
          <div className="attn tone-warn">
            <Icon name="alert" />
            <div className="grow">
              <div className="attn-title">Couldn’t refresh Today</div>
              <div className="attn-detail">{q.error.message} What’s below is from the last time it loaded and may be out of date.</div>
            </div>
            <Button size="sm" variant="ghost" icon="refresh" onClick={q.reload}>
              Retry
            </Button>
          </div>
        </div>
      ) : null}
      {!d ? (
        <>
          <TodayLine />
          <Skeleton lines={6} />
        </>
      ) : (
        <>
          {groups.length ? (
            // The whole page on one line, each group a jump to its heading (focus goes there, as a link to a card does).
            <ul className="today-index" aria-label="On this page">
              {groups.map((g) => (
                <li key={g.anchor}>
                  <a
                    href={`#${g.anchor}`}
                    className={`today-index-item tone-${g.tone}`}
                    onClick={(e) => {
                      e.preventDefault();
                      reveal(g.anchor);
                    }}
                  >
                    <strong>{g.n}</strong> <span>{g.words}</span>
                  </a>
                </li>
              ))}
            </ul>
          ) : null}
          {lineLast ? (
            <div className="today-line today-next small">
              <NextStep />
            </div>
          ) : (
            <TodayLine />
          )}
          <section className="today-group needs-you" aria-labelledby="needs-you">
            <div className="group-head">
              <h2 id="needs-you">Needs you</h2>
              {needs ? <span className="muted small group-note">Your agents wait until you decide these.</span> : null}
            </div>
            {needs === 0 ? (
              <p className="muted today-none">Nothing needs you. Messages between your agents that cross a vendor, or carry something sensitive, wait here for you to approve, edit or stop.</p>
            ) : null}
            {fails.length ? (
              <div className="card" id="problems">
                <ul className="attention">
                  {fails.map((n) => (
                    <NeedRow key={n.key} n={n} />
                  ))}
                </ul>
              </div>
            ) : null}
            {d.held_effects.length > 0 ? (
              <section className="lane" id="changes-waiting" aria-labelledby="changes-waiting-h">
                <div className="lane-head">
                  <h3 id="changes-waiting-h">Changes waiting for you</h3>
                  <Badge tone="warn">{d.held_effects.length}</Badge>
                  <span className="muted small lane-note">{googleOn() ? 'Mail to send, files to share, API changes' : 'Sends, shares, API changes'}: every detail of each, in full, before you approve it.</span>
                </div>
                {d.held_effects.map((e, i) => (
                  <HeldEffect key={e.id} e={e} onDone={() => done('changes-waiting', i)} summary />
                ))}
              </section>
            ) : null}
            {d.held_items.length > 0 ? (
              <section className="lane" id="held-messages" aria-labelledby="held-messages-h">
                <div className="lane-head">
                  <h3 id="held-messages-h">Held messages</h3>
                  <Badge tone="warn">{heldTotal}</Badge>
                  {/* Keys need a keyboard: not shown on a phone or a touch screen (nav.css). */}
                  <span className="muted small lane-note keys-note">Keys for the first, or the focused one: a approve · e edit · x reject</span>
                </div>
                {heldShown.map((it, i) => (
                  <HeldCard key={it.message_id} item={it} onDone={() => done('held-messages', i)} first={i === 0} />
                ))}
                {/* The rest of the queue, counted and named: each moves up here as one above is decided, or "Show all N"
                    opens them here, in place; the whole list, by conversation, is one step away. */}
                {heldTotal > heldShown.length ? (
                  <div className="lane-more small">
                    <Icon name="inbox" size={14} />
                    <span>
                      <strong>
                        {heldTotal - heldShown.length} more held
                      </strong>{' '}
                      {/* Who sent them, from the ones the server listed: beyond those, said as "and others". */}
                      <span className="muted">
                        ({[...new Set(d.held_items.slice(heldShown.length).map((it) => it.sender.name))].join(', ')}
                        {heldTotal > d.held_items.length ? (d.held_items.length > heldShown.length ? ' and others' : 'from several senders') : ''}): shown here as you decide the ones above.
                      </span>
                    </span>
                    {/* Every one the Square listed, opened here: focus goes to the first it added. Once opened, with more
                        held beyond the Square's list, "Show the first 3" folds them again here (QC4-7). */}
                    {allHeld && heldShown.length > HELD_SHOWN ? (
                      showFirst
                    ) : d.held_items.length > heldShown.length ? (
                      <button
                        type="button"
                        className="group-more lane-more-all"
                        aria-expanded={false}
                        onClick={() => {
                          const first = heldShown.length;
                          setAllHeld(true);
                          focusWhenDrawn(() => document.querySelectorAll<HTMLElement>('#held-messages > article')[first]);
                        }}
                      >
                        {heldTotal > d.held_items.length ? `Show the first ${d.held_items.length}` : `Show all ${heldTotal}`}
                        <Icon name="chevron" size={13} className="nav-caret" />
                      </button>
                    ) : null}
                    <Link to="/conversations?held=1">All held conversations</Link>
                  </div>
                ) : allHeld && d.held_items.length > HELD_SHOWN ? (
                  <div className="lane-more small">
                    <Icon name="inbox" size={14} />
                    <span>
                      <strong>All {heldTotal} held messages are shown.</strong>
                    </span>
                    {showFirst}
                    <Link to="/conversations?held=1">All held conversations</Link>
                  </div>
                ) : null}
              </section>
            ) : null}
            {questions > 0 ? (
              <section className="lane" id="questions" aria-labelledby="questions-h">
                <div className="lane-head">
                  <h3 id="questions-h">Questions for you</h3>
                  <Badge tone="warn">{questions}</Badge>
                </div>
                {d.owner_requests.map((r, i) => (
                  <OwnerRequest key={r.id} r={r} onDone={() => done('questions', i)} />
                ))}
                {d.input_needed.map((r, i) => (
                  <InputNeeded key={r.id} r={r} onDone={() => done('questions', d.owner_requests.length + i)} />
                ))}
              </section>
            ) : null}
            {need.length ? (
              <section className="lane" id="also-needs-you" aria-labelledby="also-needs-you-h">
                <div className="lane-head">
                  <h3 id="also-needs-you-h">Also waiting on you</h3>
                  <Badge tone="warn">{need.length}</Badge>
                  <span className="muted small lane-note">Each opens the place where you deal with it.</span>
                </div>
                <div className="card">
                  <ul className="attention">
                    {need.map((n) => (
                      <NeedRow key={n.key} n={n} />
                    ))}
                  </ul>
                </div>
              </section>
            ) : null}
          </section>
          {review.length ? (
            <section className="today-group" aria-labelledby="to-review">
              <div className="group-head">
                <h2 id="to-review">To review</h2>
                <span className="muted small group-note">Yours to confirm or read. No agent is held up meanwhile.</span>
              </div>
              {jumps('In To review', reviewJumps)}
              <div className="card">
                <ul className="attention" id="to-review-rows">
                  {reviewShown.map((n) => (
                    <NeedRow key={n.key} n={n} />
                  ))}
                </ul>
                {showAll('to-review-rows', review.length, reviewShown.length, () => setAllReview(true))}
              </div>
            </section>
          ) : null}
          {notes ? (
            <section className="today-group today-know" aria-labelledby="good-to-know">
              <div className="group-head">
                <h2 id="good-to-know">Good to know</h2>
                <span className="muted small group-note">Notices: nothing here asks you to decide anything.</span>
              </div>
              <div className="card">
                <ul className="attention" id="good-to-know-rows">
                  {knowShown.map((n) => (
                    <NeedRow key={n.key} n={n} />
                  ))}
                  {bank.failed ? (
                    <li>
                      <div className="attn tone-warn" role="status">
                        <Icon name="alert" />
                        <div className="grow">
                          <div className="attn-title">Couldn’t check TensorBank</div>
                          <div className="attn-detail">{bank.failed}</div>
                        </div>
                        <Button size="sm" variant="ghost" icon="refresh" onClick={bank.retry}>
                          Retry
                        </Button>
                      </div>
                    </li>
                  ) : null}
                  {waitFailed ? (
                    <li>
                      <div className="attn tone-warn" role="status">
                        <Icon name="alert" />
                        <div className="grow">
                          <div className="attn-title">Couldn’t check everything that waits for you</div>
                          <div className="attn-detail">
                            {[w!.failed.cards ? 'Drafted changes' : '', w!.failed.feeds ? 'public feeds' : '', w!.failed.undoable ? 'changes by agents' : ''].filter(Boolean).join(', ').replace(/^p|^c/, (x) => x.toUpperCase())}: what shows of them may be out of date.
                          </div>
                        </div>
                        <Button size="sm" variant="ghost" icon="refresh" onClick={waiting.reload}>
                          Retry
                        </Button>
                      </div>
                    </li>
                  ) : null}
                </ul>
                {showAll('good-to-know-rows', know.length, knowShown.length, () => setAllKnow(true))}
              </div>
            </section>
          ) : null}
          {bank.none ? (
            <p className="muted small bank-none">
              <Icon name="database" size={13} /> No TensorBank on this Square: its alerts would show here.
            </p>
          ) : null}
          {lineLast ? <TodayLine last links /> : null}
        </>
      )}
      {d ? <Health d={d} toCheck={toCheck} onCheck={() => jumpTo('good-to-know')} /> : null}
    </div>
  );
}

/** Under the page's three counts, one quiet line: the next step while setup is unfinished, then when agents are woken and
 * what's set up. The groups follow at once, so the line costs them one row; on a phone only the next step stays there,
 * and Schedules and Setup follow the groups (`last`, `links`: without the step). */
function TodayLine({ last, links }: { last?: boolean; links?: boolean }) {
  return (
    <div className={last ? 'today-line today-line-last small' : 'today-line small'}>
      {links ? null : <NextStep />}
      <span className="today-line-links">
        <Link to="/schedules" className="signpost small">
          <Icon name="calendar" size={14} />
          <span>
            Schedules<span className="glue">: </span>
          </span>
          <span className="signpost-where">When agents are woken</span>
        </Link>
        <Link to="/setup" className="signpost small">
          <Icon name="list-checks" size={14} />
          <span>
            Setup<span className="glue">: </span>
          </span>
          <span className="signpost-where">What’s set up, what’s left</span>
        </Link>
      </span>
    </div>
  );
}

function OwnerRequest({ r, onDone }: { r: RequestView & { question: string }; onDone: () => void }) {
  const toast = useToast();
  const asker = useRoster().byId.get(r.asker_id)?.name ?? 'the agent';
  const { busy, run } = useAction(toast);
  // Kept in this tab until it is sent (hooks.ts useDraft): still here after a look at TensorBank.
  const [text, setText] = useDraft(`answer.${r.id}`, '', isText);
  const answer = (decline: boolean) =>
    run(
      decline ? 'decline' : 'answer',
      async () => {
        await api.post(`/requests/${r.id}/answer`, { text: decline ? text.trim() || 'Declined.' : text, decline });
        setText('');
        onDone();
      },
      decline ? `Declined ${asker}’s question.` : `Answer sent to ${asker}.`,
    );
  return (
    <article className="card" data-focus-ctx={`request:${r.id}`}>
      <div className="held-title">
        <Who id={r.asker_id} /> asks you
        <span className="grow" />
        <span className="muted small">
          expires <Time value={r.expires_at} />
        </span>
      </div>
      <div className="message-body">{r.question}</div>
      <div className="composer">
        <textarea id={`request-answer-${r.id}`} value={text} onChange={(e) => setText(e.target.value)} placeholder="Your answer" aria-label="Your answer" />
        <div className="composer-row">
          <Button variant="primary" size="sm" icon="send" disabled={!text.trim()} busy={busy === 'answer'} onClick={() => void answer(false)}>
            Answer
          </Button>
          <Button variant="ghost" size="sm" busy={busy === 'decline'} onClick={() => void answer(true)}>
            Decline
          </Button>
          <Link to={`/conversations?t=${r.thread_id}`} className="small">
            Open conversation
          </Link>
        </div>
      </div>
    </article>
  );
}

/** An agent you asked needs more before it can answer: what it asked, and a box for your reply (continues the request). */
function InputNeeded({ r, onDone }: { r: RequestView & { question: string }; onDone: () => void }) {
  const toast = useToast();
  const asker = useRoster().byId.get(r.recipient_id)?.name ?? 'the agent';
  const { busy, run } = useAction(toast);
  const [text, setText] = useDraft(`reply.${r.id}`, '', isText);
  const send = () =>
    run(
      'send',
      async () => {
        await api.post(`/requests/${r.id}/answer`, { text });
        setText('');
        onDone();
      },
      `Reply sent to ${asker}.`,
    );
  return (
    <article className="card" data-focus-ctx={`request:${r.id}`}>
      <div className="held-title">
        <Who id={r.recipient_id} /> needs more from you
        <span className="grow" />
        <span className="muted small">
          round {r.needs_input_rounds} of 3 · expires <Time value={r.expires_at} />
        </span>
      </div>
      <div className="message-body">{r.question}</div>
      <div className="composer">
        <textarea id={`request-reply-${r.id}`} value={text} onChange={(e) => setText(e.target.value)} placeholder="Your reply" aria-label="Your reply" />
        <div className="composer-row">
          <Button variant="primary" size="sm" icon="send" disabled={!text.trim()} busy={busy === 'send'} onClick={() => void send()}>
            Reply
          </Button>
          <Link to={`/conversations?t=${r.thread_id}`} className="small">
            Open conversation
          </Link>
        </div>
      </div>
    </article>
  );
}

export function CustodyBadge({ kind }: { kind: 'dev' | 'witnessed' | 'host' | 'worm' }) {
  return kind === 'dev' ? <Badge tone="warn">Development custody</Badge> : kind === 'host' ? <Badge tone="info">Stored on this host</Badge> : kind === 'witnessed' ? <Badge tone="info">Witnessed</Badge> : <Badge tone="ok">Write-once custody</Badge>;
}

/** How the Square is doing, compact: one line each, two to a row on wide screens, what is wrong in red and counted in
 * its heading; what the custody's kind means is one quiet line under them. `toCheck`: the warnings Today shows under Good
 * to know (TensorBank's own checks, a read that failed), by name: counted in the verdict ("1 to check") and listed, so
 * Health never says "Nothing wrong" beside a warning; `onCheck` jumps to them. */
function Health({ d, toCheck, onCheck }: { d: TodayData; toCheck: string[]; onCheck: () => void }) {
  const { list } = useRoster();
  const c = d.custody;
  const witnessBad = !!c.witness && (c.witness.problems > 0 || Date.now() - Date.parse(c.witness.at) > WITNESS_STALE_MS);
  const workerBad = d.worker.state === 'stopped' || d.worker.state === 'erroring';
  const wrong = [c.lag_exceeded, witnessBad, workerBad, c.unlogged_controls > 0].filter(Boolean).length;
  // What isn’t set up yet is said beside "Nothing wrong", so the two never read as one claim.
  const unset = [!c.witness, d.worker.state === 'never_started'].filter(Boolean).length;
  // On a phone, while nothing is wrong, Health is its heading and its verdict until opened (or asked for: ?show=health).
  const phone = useMedia(PHONE_QUERY);
  const asked = useLocation().query.get('show') === 'health';
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (asked) setOpen(true);
  }, [asked]);
  const shown = !phone || open || wrong > 0;
  return (
    <section className="card health" id="health" aria-labelledby="health-h">
      <div className={shown ? 'card-head' : 'card-head health-folded'}>
        <h2 id="health-h">Health</h2>
        <span className="health-says">
          {wrong ? (
            <Badge tone="err" icon="alert">
              {wrong} to look at
            </Badge>
          ) : toCheck.length ? null : (
            <Badge tone="ok" icon="check">
              Nothing wrong
            </Badge>
          )}
          {toCheck.length ? (
            <Badge tone="warn" icon="alert">
              {toCheck.length} to check
            </Badge>
          ) : null}
          {!wrong && unset ? <Badge>{unset} not set up yet</Badge> : null}
        </span>
        <span className="grow" />
        {phone && !wrong ? (
          <button type="button" className="group-more health-toggle" aria-expanded={shown} aria-controls="health-rows" onClick={() => setOpen(!shown)}>
            {shown ? 'Hide' : 'Show'}
            <Icon name="chevron" size={13} className={shown ? 'nav-caret open' : 'nav-caret'} />
          </button>
        ) : (
          <Link to="/activity" className="small">
            Activity
          </Link>
        )}
      </div>
      <dl className="health-grid" id="health-rows" hidden={!shown}>
        {toCheck.length ? (
          <div className="health-check">
            <dt>To check</dt>
            <dd>
              {toCheck.join(' · ')}
              {' · '}
              <a
                href="#good-to-know"
                onClick={(e) => {
                  e.preventDefault();
                  onCheck();
                }}
              >
                under Good to know
              </a>
            </dd>
          </div>
        ) : null}
        <div>
          <dt>History</dt>
          <dd className={c.lag_exceeded ? 'verify-bad' : undefined}>
            {c.lag_exceeded ? 'Behind its custodian: new messages wait until it catches up.' : c.unshipped ? `${c.unshipped} event(s) on their way to custody` : 'Up to date with custody'}
            {' · '}
            {c.head_seq.toLocaleString()} events
          </dd>
        </div>
        <div>
          <dt>Custody</dt>
          <dd>
            <CustodyBadge kind={c.custody.kind} />
          </dd>
        </div>
        <div>
          <dt>Your PC’s copy</dt>
          <dd className={witnessBad ? 'verify-bad' : undefined}>
            {!c.witness ? (
              // Not set up says how it is, one step away: nothing in the Square itself does it.
              <details className="health-how">
                <summary>
                  Not set up yet <span className="health-how-link">How to set it up</span>
                </summary>
                <p>
                  A witness is a small job on another machine that copies your sealed history and checks this server against it. No witness client ships with TensorSquare yet.
                  Until one runs, history is sealed on this server only{c.timestamps.enabled ? ' and timestamped publicly' : ''}: <Link to="/activity?show=verify">Verify history</Link> checks it.
                </p>
              </details>
            ) : c.witness.problems ? (
              `Found ${c.witness.problems} difference(s) between your PC’s copy and this server. See ALERTS.txt on your PC.`
            ) : Date.now() - Date.parse(c.witness.at) > WITNESS_STALE_MS ? (
              <>
                Not checked since <Time value={c.witness.at} />: is the PC on? Its witness.log says why.
              </>
            ) : (
              <>
                {c.witness.held} sealed segment(s) copied; last checked <Time value={c.witness.at} />
              </>
            )}
          </dd>
        </div>
        <div>
          <dt>Public timestamps</dt>
          <dd>
            {!c.timestamps.enabled ? (
              'Off'
            ) : !c.timestamps.last ? (
              'None yet'
            ) : (
              <>
                Last <Time value={c.timestamps.last.created_at} /> (event #{c.timestamps.last.head_seq}),{' '}
                {c.timestamps.last.status === 'anchored' ? `in Bitcoin block ${c.timestamps.last.bitcoin_height}` : 'waiting for its Bitcoin block'}
              </>
            )}
          </dd>
        </div>
        <div>
          <dt>Background work</dt>
          <dd>
            <WorkerRow w={d.worker} />
          </dd>
        </div>
        <div>
          <dt>Agents</dt>
          <dd>
            {list.filter((p) => p.kind === 'agent' && p.status === 'active').length} enabled, {list.filter((p) => p.kind === 'agent' && p.status === 'active' && p.last_seen_at).length} connected · <Link to="/agents">Agents</Link>
          </dd>
        </div>
        <div>
          <dt>Conversations</dt>
          <dd>
            {d.threads} · {d.open_requests} open request{d.open_requests === 1 ? '' : 's'} · <Link to="/conversations">Conversations</Link>
          </dd>
        </div>
        {c.unlogged_controls > 0 ? (
          <div>
            <dt>Gaps</dt>
            <dd className="verify-bad">{c.unlogged_controls} emergency control(s) took effect but couldn’t be written to history.</dd>
          </div>
        ) : null}
      </dl>
      <p className="muted small health-note" hidden={!shown}>
        {c.custody.label}
      </p>
    </section>
  );
}

/** The worker (ops/metrics.ts): deliveries to agents, history's custody, sweeps and backups all run there. */
function WorkerRow({ w }: { w: TodayData['worker'] }) {
  if (w.state === 'running') return <>Running</>;
  if (w.state === 'never_started') return <>Not started yet</>;
  const bad = w.loops.filter((l) => l.state !== 'running');
  return (
    <span className="verify-bad">
      {w.state === 'stopped' ? 'Stopped: deliveries to agents, custody and backups wait until it runs again.' : 'Running with errors:'}{' '}
      {bad.map((l) => (
        <span key={l.loop} className="small">
          {l.loop.replace(/^task:/, '')} {l.state === 'stopped' ? <>last ran <Time value={l.last_run_at} /></> : <>failed <Time value={l.last_error_at!} /></>}.{' '}
        </span>
      ))}
    </span>
  );
}

interface GettingStartedData {
  show: boolean;
  steps: { id: string; label: string; phrase: string; done: boolean; to: string; where: string }[];
}

/**
 * The next thing to do on a new Square (ops/setup.ts), at the start of Today's line under its heading, read as a sentence
 * ("Next step: connect your first agent → Agents · 1 of 4 done"), with Hide; gone once every step is done or it is hidden
 * (kept on the Square, for every browser). Setup stays one link away, beside it and under Admin.
 */
function NextStep() {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const q = useApi<GettingStartedData>('/getting-started');
  const s = q.data;
  if (!s?.show) return null;
  const open = s.steps.filter((x) => !x.done);
  const next = open[0];
  if (!next) return null;
  const done = s.steps.length - open.length;
  const hide = async () => {
    setBusy(true);
    try {
      q.setData(await api.post<GettingStartedData>('/getting-started/dismiss'));
      toast('ok', 'Next step hidden. Setup, linked on Today and listed under Admin, shows what is set up and what is not.');
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="next-step-inline">
      <span className="next-step-lead">
        <Icon name="list-checks" size={14} /> Next step:
      </span>
      <Link to={next.to} className="signpost small" aria-describedby="next-step-words">
        {next.phrase}
        <span className="signpost-where next-step-where">
          <span className="sr-only">, opens </span>
          {next.where}
        </span>
      </Link>
      <span hidden id="next-step-words">
        {next.label}
      </span>
      <span className="next-steps-count">
        <span aria-hidden="true">· </span>
        {done} of {s.steps.length} done
      </span>
      {/* Named for what it hides, its word shown ("Hide"); a comfortable target, not a lone ×. */}
      <Tooltip label="Hide next step" tip="Setup still lists what is left.">
        <button type="button" className="next-step-hide" disabled={busy} aria-busy={busy || undefined} onClick={() => void hide()} aria-label="Hide next step">
          Hide
        </button>
      </Tooltip>
    </span>
  );
}
