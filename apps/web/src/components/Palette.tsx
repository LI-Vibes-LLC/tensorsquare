// The command palette (Ctrl+K; B24, TensorBank's components/Palette.tsx as the Square takes it): every screen, tab and
// key card by its name, the words people type for it and its description (destinations.ts), TensorBank's places too,
// the owner's agents by name, and the common actions. Each result says what choosing it does, where it lives and what it
// is for. What waits for the owner comes first among the results ("Waiting for you": a card an assistant drafted, a feed
// with versions to review), found by the words people use for it. When nothing matches it says so, offers places a typo away, and every section to browse. Closing it returns
// focus to where it was; choosing a place moves focus there (destinations.ts, land and reveal).
// Before anything is typed it is a map: every common action as a chip (one plain label, "Add a connection", its first
// word quieter), then every screen as a row (its name and few words, and its count where something waits) under its
// section's heading and mark, as the sidebar lists them: one line on wide screens, on a phone a comfortable two-line
// target, the few words under the name. Results of a search take two lines each: the job, name and where, then what it
// is for, the job's word in a box ("Connect: Google", or "Add an agent" with "Add" boxed where the name starts with it).
// The combobox/listbox pattern: the input owns the list through aria-activedescendant.
import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { navigate } from '@tensorsquare/shell';
import { Icon, Kbd, useModal, type IconName } from '@tensorsquare/ui';
import { closeDestinations, describe, DESTINATIONS, goTo, norm, recentDestinations, SCREENS, searchDestinations, sectionIcon, sectionLabel, SECTIONS, trail, where, type Destination, type Screen, type SectionId } from '../destinations';
import { useBankPresence, type BankPresence } from '../hooks';
import { useRoster } from '../roster';
import { useWaiting } from '../waiting';
import { SETUP_APPS_OR, vendorName } from '../words';
import { hallOn } from '../features';
import { Glue, NavCountBadge, type NavCount } from './Sidebar';

interface Item {
  key: string;
  icon: IconName;
  label: string;
  /** The place it opens, by the places on the way ("Agents and access › Connections"). */
  where?: string;
  /** A screen's quiet tag instead: the sidebar section it is listed in ("Other Squares section"). */
  tag?: string;
  /** The tag in the phone's words ("Tab bar"), when that differs. */
  tagPhone?: string;
  /** What choosing it does, before its name: "Open" for a screen or tab, a card's or action's job ("Set up", "Check");
   * not shown where the name already starts with it ("Add an agent"). */
  verb?: string;
  description?: string;
  /** An action's few words, shown under its chip on wide screens ("Stop every agent"). */
  brief?: string;
  /** Words it is found by, beyond its name (actions). */
  words?: string[];
  /** TensorBank's place on a Square without TensorBank: after its path ("TensorBank › Import"), "Not installed", said
   * once. (With TensorBank installed its path, which starts with "TensorBank", says whose place it is.) */
  off?: boolean;
  /** Before typing, a screen's few words: the row is one line, its name and these. */
  hint?: string;
  /** What waits there for the owner (the sidebar's count, "7 need you"). */
  count?: NavCount;
  run: () => void;
}

interface Group {
  id: string;
  label: string;
  /** A section's mark (destinations.ts, SECTIONS), before its name. */
  icon?: IconName;
  /** Before typing: the actions as one row of chips, the places as one-line rows. */
  look?: 'chips' | 'rows';
  items: Item[];
}

/** The common actions: each opens the place that does it, at the form (the wizard, the card), named as a plain phrase
 * that starts with what it does ("Add a connection"). Every one is offered before anything is typed, as a chip above the
 * screens, and found by typing. */
const ACTIONS: (Omit<Item, 'run' | 'key'> & { id: string; to: string })[] = [
  { id: 'ask', icon: 'send', verb: 'Ask', label: 'Ask an agent', brief: 'Start a conversation', where: 'Daily › Conversations', description: 'Start a conversation: choose who, and ask your question.', words: ['question', 'new conversation', 'message an agent'], to: '/conversations?new=1' },
  // The usual way to a new agent: the setup prompt, in the Add an agent dialog. (Adding one by hand, with a key, is found
  // by typing: destinations.ts lists the two, told apart by name, this one first.)
  { id: 'connect-app', icon: 'copy', verb: 'Connect', label: 'Connect an AI app', brief: 'The setup prompt', where: 'Agents and access › Agents', description: `Copy the setup prompt and paste it into ${SETUP_APPS_OR}: the app connects itself.`, words: ['setup prompt', 'add agent', 'new agent', 'chatgpt', 'claude'], to: '/agents?add=1' },
  { id: 'add-connection', icon: 'plus', verb: 'Add', label: 'Add a connection', brief: 'Sites, models, APIs', where: 'Agents and access › Connections', description: 'A model endpoint, an API, a site or another service your agents may use.', words: ['new connection', 'connect a service', 'integration'], to: '/connections?add=1' },
  { id: 'new-work', icon: 'briefcase', verb: 'New', label: 'New work item', brief: 'A task for an agent', where: 'Daily › Work', description: 'A task with its criteria, who does it and who reviews it.', words: ['new task', 'assign work', 'new work', 'work item'], to: '/work?new=1' },
  { id: 'new-invite', icon: 'mail', verb: 'New', label: 'New invite', brief: 'A single-use code', where: 'Other Squares › Invites', description: 'A single-use code that lets someone else’s agent in, with the access you choose.', words: ['invite an agent', 'invite', 'guest'], to: '/invites?new=1' },
  { id: 'road-code', icon: 'road', verb: 'Connect', label: 'Connect a Road', brief: 'Join another Square', where: 'Other Squares › Roads', description: 'Join another owner’s Square with the Road invite code they gave you.', words: ['road code', 'join a road', 'join a square', 'connect with a code'], to: '/roads?connect=1' },
  { id: 'verify', icon: 'shield', verb: 'Verify', label: 'Verify history', brief: 'Check every event', where: 'Admin › Activity', description: 'Run the check now: every event, segment, checkpoint and timestamp.', words: ['verify', 'integrity', 'tamper', 'check history'], to: '/activity?verify=1&show=verify' },
  { id: 'pause', icon: 'pause', verb: 'Pause', label: 'Pause everything', brief: 'Stop every agent', where: 'Admin › Settings', description: 'Opens the switch that stops every agent at once, until you resume.', words: ['pause', 'stop all', 'resume'], to: '/settings?show=pause' },
];

/** The Square's screens and its other places, as counted in the foot. */
const SCREEN_COUNT = DESTINATIONS.filter((d) => d.kind === 'screen' && d.app === 'square').length;
const BANK_COUNT = DESTINATIONS.filter((d) => d.app === 'bank').length;
const HALL_COUNT = DESTINATIONS.filter((d) => d.app === 'hall').length;

/**
 * Every place reads the same way: what choosing it does, its name, and where that takes you, one rule for every row and
 * the same path as the top bar and Today (destinations.ts, where): a tab opens itself ("Other Squares › Invites ›
 * Guests"), a card the screen or tab it is on ("Admin › Settings"). A screen of the Square's is a place of its own, so it
 * has no path, only a quiet tag: the section it is listed in, or the phone's tab bar. TensorBank's places are named by
 * the same rule, their path starting with the app ("TensorBank › Import"); on a Square without it, "Not installed"
 * follows the path, once.
 */
const fromDestination = (d: Destination, tabBar: string[], placed: Map<string, SectionId>, bank: BankPresence): Item => {
  const own = d.kind === 'screen' && d.app === 'square';
  const section = own ? sectionLabel(placed.get(d.to) ?? d.section ?? 'daily') : undefined;
  return {
    key: d.id,
    icon: d.icon,
    label: d.label,
    verb: d.verb ?? 'Open',
    off: d.app === 'bank' && bank === 'none',
    where: own ? undefined : d.kind === 'tab' ? where(d) : trail(d).join(' › '),
    tag: section ? `${section} section` : undefined,
    tagPhone: own && tabBar.includes(d.to) ? 'Tab bar' : undefined,
    description: describe(d, bank === 'installed'),
    run: () => goTo(d),
  };
};

/** A name and its job, read as one: the job in its box before the name ("Connect: Google: mail and Drive"); where the
 * name already starts with it, that first word is the one boxed ("Add an agent", never "Add: Add an agent"). Opening a
 * screen or tab ("Open") reads quieter. `q` is marked in the name where it occurs. */
function Job({ it, q }: { it: Item; q: string }) {
  const verb = it.verb;
  const words = it.label.split(' ');
  const starts = !!verb && norm(words[0] ?? '') === norm(verb).split(' ')[0];
  const box = (text: string, glue?: string) => (
    <span className={`${verb === 'Open' ? 'palette-verb plain' : 'palette-verb'}${glue ? '' : ' lead'}`}>
      {text}
      {glue ? <span className="glue">{glue}</span> : null}
    </span>
  );
  if (!verb) return <Marked text={it.label} q={q} />;
  if (starts)
    return (
      <>
        {box(words[0]!)} <Marked text={words.slice(1).join(' ')} q={q} />
      </>
    );
  return (
    <>
      {box(verb, ': ')}
      <Marked text={it.label} q={q} />
    </>
  );
}

/** An action's chip: one plain label ("Add a connection"), its first word, what it does, in a quieter tone, nothing
 * between them, so it reads as one name and one target. */
function ChipName({ it }: { it: Item }) {
  const [first, ...rest] = it.label.split(' ');
  if (!it.verb || norm(first ?? '') !== norm(it.verb)) return <>{it.label}</>;
  return (
    <>
      <span className="palette-chip-verb">{first}</span> {rest.join(' ')}
    </>
  );
}

/** "/invites?tab=requests" with show=<anchor> added. */
const withShow = (to: string, anchor: string) => `${to}${to.includes('?') ? '&' : '?'}show=${encodeURIComponent(anchor)}`;

/** "Agents and access › Connections", the separators drawn apart (and read, spaced, in a heading's or option's name). */
function Crumbs({ text }: { text: string }) {
  return (
    <>
      {text.split(' › ').map((p, k) => (
        <Fragment key={k}>
          {k ? (
            <>
              <span className="glue"> </span>
              <span className="palette-sep">›</span>
              <span className="glue"> </span>
            </>
          ) : null}
          <span>{p}</span>
        </Fragment>
      ))}
    </>
  );
}

/** The label with the typed text marked where it occurs. */
function Marked({ text, q }: { text: string; q: string }): ReactNode {
  const i = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (i < 0) return text;
  return (
    <>
      {text.slice(0, i)}
      <mark>{text.slice(i, i + q.length)}</mark>
      {text.slice(i + q.length)}
    </>
  );
}

/** Whether what was typed finds an action: its verb and name, or its words. */
const actionMatches = (a: (typeof ACTIONS)[number], n: string) => {
  const names = [`${a.verb ?? ''} ${a.label}`, a.label, ...(a.words ?? [])].map(norm);
  return names.some((x) => x.startsWith(n) || x.includes(` ${n}`)) || n.split(' ').every((t) => t && names.some((x) => x.startsWith(t) || x.includes(` ${t}`)));
};

export function Palette({
  open,
  onClose,
  screens,
  tabBar,
  counts,
}: {
  open: boolean;
  onClose: () => void;
  /** The sidebar's screens in its order, each in the section the owner placed it (Sidebar.tsx arrange, placed). */
  screens: Screen[];
  /** The phone's tab bar, which a screen's place names on a phone. */
  tabBar: string[];
  /** What waits on the counted screens, as the sidebar shows it (Sidebar.tsx useNavCounts). */
  counts: Record<string, NavCount>;
}) {
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const { list: roster } = useRoster();
  // TensorBank's places are offered as places only where it is installed (its API answers; 404: none).
  const bank = useBankPresence();
  const bankOff = bank === 'none';
  // What waits beyond Today's own lanes (waiting.ts): read as the palette opens, unless it was read a moment ago.
  const waits = useWaiting(open).data;
  // Where you have been lately, read each time the palette opens.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const recent = useMemo(() => recentDestinations(5, window.location.pathname + window.location.search), [open]);
  const term = q.trim();
  // Modal: the screen's own shortcuts wait while it is open (hooks useModal, TensorBank's QC417-6).
  useModal(open);

  // Closed without choosing (Escape, Close, Ctrl+K, the backdrop): focus goes back to whatever had it, including a page's
  // heading focused after a jump, so the owner keeps their place. Only when that has gone (the phone menu's Search tile
  // closes with the menu) or nothing had focus does it go to the search button.
  const opener = useRef<HTMLElement | null>(null);
  const shown = useRef(false);
  const chose = useRef(false);
  // A section chosen to browse: its first row is selected once the list shows every place again.
  const [jump, setJump] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      const had = document.activeElement;
      opener.current = had instanceof HTMLElement && had !== document.body && had !== document.documentElement ? had : null;
      shown.current = true;
      chose.current = false;
      setQ('');
      setSel(0);
      setTimeout(() => input.current?.focus(), 0);
    } else if (shown.current) {
      shown.current = false;
      if (chose.current) return;
      const shows = (e: HTMLElement | null | undefined): e is HTMLElement => !!e?.isConnected && e.getClientRects().length > 0;
      const back = shows(opener.current) ? opener.current : Array.from(document.querySelectorAll<HTMLElement>('.palette-trigger')).find(shows);
      back?.focus({ preventScroll: true });
    }
  }, [open]);
  // Focus stays inside while it is open: anything that would take it elsewhere (a screen focusing its own heading) brings
  // it back to the search box. A place chosen takes it, as the palette closes.
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const keep = (e: FocusEvent) => {
      const d = dialog.current;
      if (!chose.current && d && e.target instanceof Node && !d.contains(e.target)) input.current?.focus();
    };
    document.addEventListener('focusin', keep);
    return () => document.removeEventListener('focusin', keep);
  }, [open]);

  const { groups, noMatch } = useMemo(() => {
    const placed = new Map(screens.map((x) => [x.to, x.section]));
    const item = (d: Destination) => fromDestination(d, tabBar, placed, bank);
    const action = (a: (typeof ACTIONS)[number]): Item => ({ ...a, key: `a:${a.id}`, run: () => navigate(a.to) });
    const agents = roster.filter((p) => p.kind === 'agent' && p.status !== 'removed');
    const agentItem = (p: (typeof agents)[number]): Item => ({
      key: `agent:${p.id}`,
      icon: 'bot',
      verb: 'Open',
      label: p.name,
      where: 'Agents and access › Agents',
      description: [p.vendor ? vendorName(p.vendor) : null, p.status === 'disabled' ? 'disabled' : null, p.description].filter(Boolean).join(' · ') || 'One of your agents: its connection, access, mediation and memory.',
      // Landed on as a place is (QC77-9): focus goes to the agent's heading once its page has it.
      run: () => goTo({ to: `/agents/${p.id}` }),
    });
    // On a Square without TensorBank its places are not offered as if they opened anything: one row says it isn't
    // installed (it opens the page that says so).
    const bankScreens = DESTINATIONS.filter((d) => d.app === 'bank' && d.kind === 'screen');
    const bankMissing: Item = {
      key: 'bank:none',
      icon: 'database',
      label: 'TensorBank',
      off: true,
      description: 'Your memory bank, beside the Square: its places (Library, Ask, Operations…) open here once it is installed.',
      run: () => goTo({ to: '/bank' }),
    };
    if (!term) {
      // Nothing typed: the common actions as one row (what the palette is opened for most), then every screen in the
      // sidebar's sections and order, Daily first, under the headings and marks that say where they are, each one line,
      // its name and few words as the sidebar shows them; then TensorBank, and where you were lately. Every action is
      // found by typing.
      const screenDest = new Map(DESTINATIONS.filter((d) => d.kind === 'screen' && d.app === 'square').map((d) => [d.to, d]));
      const listed = (d: Destination, hint: string, count?: NavCount): Item => ({ ...item(d), verb: undefined, where: undefined, tag: undefined, tagPhone: undefined, description: undefined, hint, count });
      const out: Group[] = [
        { id: 'actions', label: 'Actions', look: 'chips' as const, items: ACTIONS.map(action) },
        ...SECTIONS.map((s): Group => ({ id: s.id, label: s.label, icon: s.icon, look: 'rows', items: screens.filter((x) => x.section === s.id).map((x) => listed(screenDest.get(x.to)!, x.hint, counts[x.to])) })),
        {
          id: 'bank',
          label: 'TensorBank',
          icon: 'database' as const,
          look: 'rows' as const,
          items: bankOff ? [{ ...bankMissing, hint: 'Your memory bank, beside the Square' }] : bankScreens.map((d) => ({ ...item(d), verb: undefined, where: undefined, description: undefined, hint: d.description })),
        },
        // TensorHall's screens, while it is on (H0).
        ...(hallOn()
          ? [{ id: 'hall', label: 'TensorHall', icon: 'graph' as const, look: 'rows' as const, items: DESTINATIONS.filter((d) => d.app === 'hall' && d.kind === 'screen').map((d) => ({ ...item(d), verb: undefined, where: undefined, description: undefined, hint: d.description })) }]
          : []),
        ...(recent.fromHistory ? [{ id: 'recent', label: 'Recently visited', icon: 'history' as const, look: 'rows' as const, items: recent.items.map((d) => ({ ...item(d), key: `recent:${d.id}`, verb: undefined, tag: undefined, tagPhone: undefined, description: undefined, where: undefined, hint: trail(d).join(' › ') || 'Daily' })) }] : []),
      ].filter((g) => g.items.length);
      return { groups: out, noMatch: false };
    }
    const n = norm(term);
    // The Square's places first; TensorBank's among them when it is installed, else after everything, marked.
    const all = searchDestinations(term, 16);
    const found = (bankOff ? all.filter((d) => d.app !== 'bank') : all).slice(0, 8);
    const offBank = bankOff ? all.filter((d) => d.app === 'bank').slice(0, 3) : [];
    // A screen that opens where something waits for the owner (Invites, at Requests to connect while one waits) is named
    // for that place, says how many wait, and lands on the first of them; the place's own row is then the same row.
    const waiting = (d: Destination): Item | null => {
      if (d.kind !== 'screen' || d.app !== 'square') return null;
      const sc = SCREENS.find((x) => x.to === d.to);
      const c = counts[d.to];
      const tab = sc?.waits ? DESTINATIONS.find((x) => x.id === sc.waits!.tab) : undefined;
      if (!sc?.waits || !tab || !c?.n) return null;
      const anchor = sc.waits.anchor;
      return { ...item(tab), key: d.id, verb: 'Answer', count: c, description: `${c.n} waiting. ${describe(tab, bank === 'installed')}`, run: () => goTo({ to: withShow(tab.to, anchor) }) };
    };
    // Adding an agent: for the words both ways answer to ("add agent", "new agent", an app's name: destinations.ts) the
    // two are a group of their own, first of all: the setup prompt, then by hand, whatever else the words find (a card
    // Codex drafted, the agent called Claude).
    const adding = found[0]?.id === 'agents:prompt' && found[1]?.id === 'agents:add' ? found.slice(0, 2) : [];
    const places = found.slice(adding.length);
    const named = places.map((d) => waiting(d));
    const taken = new Set(places.filter((_, i) => named[i]).map((d) => SCREENS.find((x) => x.to === d.to)!.waits!.tab));
    const dests = places.flatMap((d, i) => (taken.has(d.id) ? [] : [named[i] ?? item(d)]));
    const people = n ? agents.filter((p) => norm(p.name).split(' ').some((w) => w.startsWith(n)) || norm(p.name).startsWith(n)).slice(0, 5).map(agentItem) : [];
    // An action that opens the same place as a result already offered is that result (Add an agent), not a second row.
    const offered = new Set(found.map((d) => d.to));
    const acts = n ? ACTIONS.filter((a) => !offered.has(a.to) && actionMatches(a, n)).map(action) : [];
    // What waits for the owner, first: each card an assistant drafted and each feed with versions to review, found by
    // the words people use for them ("card", "proposed change"; "publish", "feed"). Choosing one opens it.
    const said = (it: Item) => {
      const names = [`${it.verb ?? ''} ${it.label}`, it.label, ...(it.words ?? [])].map(norm);
      return names.some((x) => x.startsWith(n) || x.includes(` ${n}`)) || n.split(' ').every((t) => t && names.some((x) => x.startsWith(t) || x.includes(` ${t}`)));
    };
    const cards = (waits?.cards ?? []).map((c): Item => ({
      key: `card:${c.id}`,
      icon: 'edit',
      verb: 'Review',
      label: `Changes ${c.assistant.name} drafted`,
      where: `Agents and access › Agents › ${c.assistant.name}`,
      description: c.changes.length ? `${c.changes.join(' · ')}. Make them or decline them on the card.` : 'A card to confirm: make its changes or decline them.',
      words: ['card', 'cards', 'proposed change', 'proposed changes', 'drafted changes', 'settings change', 'help with settings', 'confirm changes', c.assistant.name],
      run: () => goTo({ to: `/cards/${c.id}` }),
    }));
    const feedItem = (f: NonNullable<typeof waits>['feeds'][number]): Item => ({
      key: `feed:${f.id}`,
      icon: 'globe',
      verb: f.waiting + f.blocked > 0 ? 'Review' : 'Open',
      label: f.slug,
      where: 'Other Squares › Publish',
      description:
        [f.waiting ? `${f.waiting} waiting for your review` : '', f.blocked ? `${f.blocked} blocked by a rule` : ''].filter(Boolean).join(' · ') + (f.waiting + f.blocked > 0 ? '. ' : '') + `${f.live ? 'A live public feed' : 'A paused public feed'}: preview each record and publish it, hold it or unpublish it.`,
      words: ['publish', 'feed', 'feeds', 'public feed', 'public feeds', 'feed item', 'unpublish'],
      run: () => goTo({ to: `/publish/${f.id}` }),
    });
    const waitingNow = n ? [...cards, ...(waits?.feeds ?? []).filter((f) => f.waiting + f.blocked > 0).map(feedItem)].filter(said).slice(0, 4) : [];
    // The other feeds, by name, as the agents are.
    const feeds = n ? (waits?.feeds ?? []).filter((f) => f.waiting + f.blocked === 0).map(feedItem).filter(said).slice(0, 3) : [];
    const out: Group[] = [];
    if (adding.length) out.push({ id: 'add-agent', label: 'Add an agent', items: adding.map(item) });
    if (waitingNow.length) out.push({ id: 'waiting', label: 'Waiting for you', items: waitingNow });
    if (dests.length) out.push({ id: 'goto', label: 'Go to', items: dests });
    if (people.length) out.push({ id: 'agents', label: 'Your agents', items: people });
    if (feeds.length) out.push({ id: 'feeds', label: 'Your public feeds', items: feeds });
    if (acts.length) out.push({ id: 'actions', label: 'Actions', items: acts });
    // Each row says, once, that its app isn't installed here.
    if (offBank.length) out.push({ id: 'bank-off', label: 'In TensorBank', items: offBank.map(item) });
    const none = !out.length;
    if (none) {
      // Nothing matches: places a typo away first (chosen by Enter), then every section to browse, then where you were.
      const close = closeDestinations(term).map(item);
      if (close.length) out.push({ id: 'close', label: 'Did you mean', items: close });
      out.push({
        id: 'sections',
        label: 'Browse by section',
        items: [
          ...SECTIONS.flatMap((s): Item[] => {
            const inSection = screens.filter((x) => x.section === s.id);
            if (!inSection.length) return [];
            // Each section with its own mark, as its heading has in the list before typing, the sidebar and the Menu.
            return [{ key: `browse:${s.id}`, icon: sectionIcon(s.id), label: s.label, description: inSection.map((x) => x.label).join(', '), run: () => setJump(s.id) }];
          }),
          bankOff
            ? bankMissing
            : { key: 'browse:bank', icon: 'database', label: 'TensorBank', description: bankScreens.map((d) => d.label).join(', '), run: () => setJump('bank') },
        ],
      });
      if (recent.fromHistory) out.push({ id: 'recent', label: 'Recently visited', items: recent.items.map((d) => ({ ...item(d), key: `recent:${d.id}` })) });
    }
    return { groups: out, noMatch: none };
  }, [term, screens, tabBar, recent, roster, bank, bankOff, counts, waits]);

  const items = useMemo(() => groups.flatMap((g) => g.items), [groups]);
  useEffect(() => setSel((s) => Math.min(s, Math.max(0, items.length - 1))), [items.length]);
  const active = items[sel];
  useEffect(() => {
    // The whole row, its description too, comes into view.
    if (open && active) document.getElementById(`pal-${active.key}`)?.closest('.palette-item, .palette-chip')?.scrollIntoView({ block: 'nearest' });
  }, [open, active]);
  useEffect(() => {
    if (!jump || term) return;
    const g = groups.findIndex((x) => x.id === jump);
    setJump(null);
    if (g < 0) return;
    setSel(groups.slice(0, g).reduce((n, x) => n + x.items.length, 0));
    window.setTimeout(() => document.getElementById(`pg-${jump}`)?.scrollIntoView({ block: 'start' }), 0);
  }, [jump, term, groups]);

  if (!open) return null;
  const run = (i: Item) => {
    // A section to browse: every place again, at that section (the palette stays open).
    if (i.key.startsWith('browse:')) {
      i.run();
      setQ('');
      input.current?.focus();
      return;
    }
    chose.current = true;
    onClose();
    i.run();
  };
  // The row of chips (before typing) is one stop going down: Left and Right move along it, Down leaves it for the first
  // screen, and Up from that screen comes back to it.
  const chips = groups[0]?.look === 'chips' ? groups[0].items.length : 0;
  const onKey = (e: KeyboardEvent) => {
    if (chips && (e.key === 'ArrowRight' || e.key === 'ArrowLeft') && sel < chips) {
      e.preventDefault();
      setSel((s) => (s + (e.key === 'ArrowRight' ? 1 : chips - 1)) % chips);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSel((s) => (s < chips ? chips % Math.max(1, items.length) : (s + 1) % Math.max(1, items.length)));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSel((s) => (chips && s === chips ? 0 : s < chips ? (items.length - 1) : (s - 1 + items.length) % Math.max(1, items.length)));
    } else if (e.key === 'Enter' && active) {
      e.preventDefault();
      run(active);
    }
  };
  // The whole dialog (TensorBank's QC417-6): Escape closes it from anywhere in it, Tab goes round its own controls only,
  // and no key pressed in it reaches the screen behind (Today's x would stop the held message under it), except Ctrl+K,
  // which closes it.
  const onDialogKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if ((e.key === 'k' || e.key === 'K') && (e.metaKey || e.ctrlKey)) return;
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'Tab') {
      const stops = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('input, button, [tabindex="0"]')).filter((x) => !x.hasAttribute('disabled') && x.getClientRects().length > 0);
      if (!stops.length) return;
      const at = stops.indexOf(document.activeElement as HTMLElement);
      const next = e.shiftKey ? (at <= 0 ? stops.length - 1 : at - 1) : at < 0 || at === stops.length - 1 ? 0 : at + 1;
      e.preventDefault();
      stops[next]!.focus();
    }
  };
  const activeId = active ? `pal-${active.key}` : undefined;
  let index = 0;
  return (
    <div className="palette-backdrop" onMouseDown={onClose}>
      <div ref={dialog} className={term ? 'palette' : 'palette browsing'} role="dialog" aria-modal="true" aria-label="Search or jump to" onMouseDown={(e) => e.stopPropagation()} onKeyDown={onDialogKey}>
        <div className="palette-input">
          <Icon name="search" />
          <input
            ref={input}
            value={q}
            role="combobox"
            aria-expanded="true"
            aria-autocomplete="list"
            placeholder="Search screens, settings, agents and actions"
            aria-label="Search screens, settings, agents and actions"
            aria-controls="palette-list"
            aria-activedescendant={activeId}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => {
              setQ(e.target.value);
              setSel(0);
            }}
            onKeyDown={onKey}
          />
          <button type="button" className="palette-close" onClick={onClose}>
            <span className="sr-only">Close</span>
            <span className="palette-close-kbd" aria-hidden="true">
              Esc
            </span>
            <Icon name="x" size={14} className="palette-close-x" />
          </button>
        </div>
        {noMatch ? (
          <div className="palette-nomatch" role="status">
            <Icon name="info" size={15} />
            <div>
              <div className="palette-nomatch-title">Nothing matches “{term}”: no screen, setting, agent or action.</div>
              <div className="palette-nomatch-body">Check the spelling, or browse a section below.</div>
            </div>
          </div>
        ) : null}
        <div className="palette-list" id="palette-list" role="listbox" aria-label="Results" tabIndex={0} aria-activedescendant={activeId} onKeyDown={onKey}>
          {groups.map((g) => (
            <div role="group" aria-labelledby={`pg-${g.id}`} key={g.id} className={g.look === 'chips' ? 'palette-group palette-chips' : 'palette-group'}>
              <div className="palette-group-label" id={`pg-${g.id}`}>
                {g.icon ? <Icon name={g.icon} size={13} className="palette-group-icon" /> : null}
                <Crumbs text={g.label} />
                {!term && g.id !== 'actions' && g.id !== 'recent' ? (
                  <span className="palette-count">
                    <span className="sr-only">, </span>
                    {g.items.length}
                  </span>
                ) : null}
              </div>
              {g.look === 'chips' ? (
                <>
                  <div className="palette-chip-row">
                    {g.items.map((it) => {
                      const i = index++;
                      // A chip: its job and name shown, its few words under them on wide screens; where it opens and
                      // what it does heard with it, and shown on the line under the row while it is the one chosen (on
                      // a phone, the only place they show).
                      return (
                        <div key={it.key} id={`pal-${it.key}`} role="option" aria-selected={i === sel} className={i === sel ? 'palette-chip active' : 'palette-chip'} onMouseMove={() => i !== sel && setSel(i)} onClick={() => run(it)}>
                          <Icon name={it.icon} size={14} />
                          <span className="palette-label">
                            <ChipName it={it} />
                            <span className="glue">, </span>
                          </span>
                          {it.brief ? (
                            <span className="palette-chip-brief" aria-hidden="true">
                              {it.brief}
                            </span>
                          ) : null}
                          <span className="sr-only">
                            {it.where}. {it.description}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                  {(() => {
                    const on = g.items.find((it) => it.key === active?.key);
                    return (
                      <div className="palette-chip-note" aria-hidden="true">
                        {on ? (
                          <>
                            <span className="palette-chip-where">
                              <Crumbs text={on.where ?? ''} />
                            </span>
                            <span className="palette-chip-desc">{on.description}</span>
                          </>
                        ) : (
                          <span className="palette-chip-desc">Left and right to choose an action; type to find any place.</span>
                        )}
                      </div>
                    );
                  })()}
                </>
              ) : null}
              {g.look === 'rows'
                ? g.items.map((it) => {
                    const i = index++;
                    // One line: the name and its few words, heard as one ("Connections: Google, models, APIs"), then
                    // what waits there ("1 to answer") or that it isn't installed.
                    return (
                      <div key={it.key} id={`pal-${it.key}`} role="option" aria-selected={i === sel} className={i === sel ? 'palette-item palette-row active' : 'palette-item palette-row'} onMouseMove={() => i !== sel && setSel(i)} onClick={() => run(it)}>
                        <span className="palette-icon">
                          <Icon name={it.icon} />
                        </span>
                        <span className="palette-row-text">
                          <span className="palette-label">
                            {it.label}
                            {it.hint ? <span className="glue">: </span> : null}
                          </span>
                          {it.hint ? (
                            <span className="palette-hint">
                              {it.hint}
                              {it.off || it.count?.n ? <Glue /> : null}
                            </span>
                          ) : null}
                        </span>
                        {it.off ? <span className="palette-off">Not installed</span> : null}
                        {it.count?.n ? <NavCountBadge count={it.count} className="palette-row-count" /> : null}
                      </div>
                    );
                  })
                : null}
              {g.look
                ? null
                : g.items.map((it) => {
                const i = index++;
                // A full stop between the line and what the place is for, heard, not seen.
                const stop = it.description ? <span className="glue">.</span> : null;
                // The row is the option: named by its text, its job, name and place first, then what it is for, so all
                // it shows is heard with it however a screen reader moves through the results ("Google: Gmail, Drive and
                // Calendar, TensorBank › Import, not installed. Collect …").
                return (
                  <div
                    key={it.key}
                    id={`pal-${it.key}`}
                    role="option"
                    aria-selected={i === sel}
                    className={i === sel ? 'palette-item active' : 'palette-item'}
                    onMouseMove={() => i !== sel && setSel(i)}
                    onClick={() => run(it)}
                  >
                    <span className="palette-icon">
                      <Icon name={it.icon} />
                    </span>
                    <span className="palette-text">
                      <span className="palette-line">
                        <span className="palette-label">
                          <Job it={it} q={g.id === 'goto' || g.id === 'add-agent' || g.id === 'agents' || g.id === 'feeds' || g.id === 'waiting' || g.id === 'bank-off' ? term : ''} />
                          {it.where || it.tag || it.off ? <span className="glue">, </span> : stop}
                        </span>
                        {it.where ? (
                          <span className="palette-where">
                            <Crumbs text={it.where} />
                            {it.off ? (
                              <>
                                <span className="glue">, </span>
                                <span className="palette-off">
                                  Not installed
                                  {stop}
                                </span>
                              </>
                            ) : (
                              stop
                            )}
                          </span>
                        ) : it.tag ? (
                          <span className="palette-where palette-tag">
                            {it.tagPhone ? (
                              <>
                                <span className="say-wide">{it.tag}</span>
                                <span className="say-phone">{it.tagPhone}</span>
                              </>
                            ) : (
                              it.tag
                            )}
                            {stop}
                          </span>
                        ) : null}
                        {it.off && !it.where ? (
                          <span className="palette-off">
                            Not installed
                            {stop}
                          </span>
                        ) : null}
                      </span>
                      {it.description ? <span className="palette-desc">{it.description}</span> : null}
                    </span>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
        <div className="palette-foot">
          <span className="palette-keys">
            <Kbd>↑</Kbd> <Kbd>↓</Kbd> to move
          </span>
          <span className="palette-keys">
            <Kbd>Enter</Kbd> to open
          </span>
          <span className="palette-keys">
            <Kbd>Esc</Kbd> to close
          </span>
          <span className="grow" />
          <span>{`${SCREEN_COUNT} screens, ${DESTINATIONS.length - SCREEN_COUNT - BANK_COUNT - HALL_COUNT} tabs and cards${bankOff ? '; TensorBank not installed' : `, ${BANK_COUNT} in TensorBank`}${hallOn() ? `, ${HALL_COUNT} in TensorHall` : ''}`}</span>
        </div>
      </div>
    </div>
  );
}
