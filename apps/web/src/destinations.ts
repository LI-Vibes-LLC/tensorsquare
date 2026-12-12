// Every place in the owner's app, in one list (B24, TensorBank's navigation redesign as the Square takes it): the
// sidebar's screens in their sections, the tabs inside them, the cards people go looking for (Settings' Emergency stop,
// Schedules' time zone), and TensorBank's own places (bank-destinations.json, generated from the Bank's registry). The
// sidebar, the phone's tab bar and Menu, the command palette, the top bar's path, Today's signposts and the Setup page
// all read from here, so a place is called the same, described the same and found by the same words everywhere.
//
// One word for each thing, everywhere: an "agent" is an AI app or bot that works for the owner through the Square (it has
// a key or signed in); a "connection" is a service agents use (Google, a model endpoint, an API, a site), its credentials
// in the vault; a "schedule" wakes an agent at set times; a "guest" is someone else's agent let in by an invite, and a
// "Road" joins this Square to another owner's. TensorBank's "workers" are the agents doing the Bank's own AI work.
//
// The navigation's own words: the "sidebar" (wide screens); on a phone the "tab bar", four screens of the owner's
// choosing, and "Menu", its last tab, which lists every screen; "Daily", the owner's short list at the top of both; and
// "Customize navigation", which chooses the screens in Daily ("In Daily"), orders the sections and chooses the tab bar's
// four. A path names the section, then the screen, then the tab, then the card ("Agents and access › Connections ›
// Google"), only in that order, joined with " › ", the same in the palette, the top bar and Today's signposts (where).
// TensorBank's places are named the same way after "TensorBank" ("TensorBank › Operations › AI work › Work queue").
import { isIconName, isStringList, keyboardInput, readStored, writeStored, type IconName } from '@tensorsquare/ui';
import { navigate } from '@tensorsquare/shell';
import bankPlaces from './bank-destinations.json';
import { googleOn, hallOn } from './features';
import { SETUP_APPS_OR } from './words';

export type SectionId = 'daily' | 'agents' | 'reach' | 'admin';

/** The sidebar's sections, in order (the owner can reorder them, Daily stays first). Daily is the short list used most;
 * the others are headings that fold their screens away. Each section has a mark of its own, used by none of its screens,
 * and it marks the section's heading wherever the section is named as a group: the sidebar, the phone's Menu, the
 * palette's list before typing and its Browse by section, and Customize navigation. */
export const SECTIONS: { id: SectionId; label: string; about: string; icon: IconName }[] = [
  { id: 'daily', label: 'Daily', about: 'The screens used most', icon: 'pin' },
  { id: 'agents', label: 'Agents and access', about: 'Who works for you and what they may use', icon: 'key' },
  { id: 'reach', label: 'Other Squares', about: 'Invites, Roads and being found', icon: 'globe' },
  { id: 'admin', label: 'Admin', about: 'History, setup and settings', icon: 'overview' },
];

export const sectionIcon = (id: SectionId): IconName => SECTIONS.find((s) => s.id === id)!.icon;

export const sectionLabel = (id: SectionId): string => SECTIONS.find((s) => s.id === id)!.label;

/** Today is always in Daily (it is home). Another of Daily's own screens taken out of it (Customize navigation) goes under
 * the section it fits best, after that section's own screens. */
export const DAILY_FOLDS: Record<string, SectionId> = {
  '/conversations': 'agents',
  '/work': 'agents',
};

/** A sidebar screen. `to` is also its key in the owner's saved arrangement (/ui/nav). */
export interface Screen {
  to: string;
  label: string;
  /** A few words, shown under the name wherever the screen is chosen from a list (the sidebar, the phone menu, the
   * palette before anything is typed). */
  hint: string;
  icon: IconName;
  section: SectionId;
  /** What you find and do there, beyond its few words (never repeating them): its tooltip in the sidebar, what screen
   * readers hear after its name, its line in the palette and its tile in the phone menu. */
  description: string;
  /** Its description on a Square with TensorBank installed, where the screen does more (describe). */
  withBank?: string;
  synonyms: string[];
  match: (path: string) => boolean;
  /** Where the screen opens while something waits there for the owner (its count, Sidebar.tsx): the tab that holds it
   * (a destination's id) and the waiting item's stable id there. The palette names the screen's result for that place
   * ("Answer: Requests to connect"), and choosing it lands on the first thing waiting. */
  waits?: { tab: string; anchor: string };
}

const at =(prefix: string) => (p: string) => p === prefix || p.startsWith(`${prefix}/`);

export const SCREENS: Screen[] = [
  {
    to: '/',
    label: 'Today',
    hint: 'What needs you',
    icon: 'sun',
    section: 'daily',
    description: 'Messages held for your approval, changes and questions waiting, and how the Square is doing.',
    withBank: 'Messages held for your approval, changes and questions waiting, TensorBank’s alerts, and how the Square is doing.',
    synonyms: ['home', 'dashboard', 'start page', 'needs you', 'inbox', 'approve', 'held messages', 'health'],
    match: (p) => p === '/',
  },
  {
    to: '/conversations',
    label: 'Conversations',
    hint: 'What your agents say',
    icon: 'ask',
    section: 'daily',
    description: 'Every conversation between your agents and with you: what was written, edited before delivery, and who got it.',
    synonyms: ['threads', 'messages', 'chat', 'talk', 'delivered', 'held conversations', 'ask an agent'],
    match: at('/conversations'),
  },
  {
    to: '/work',
    label: 'Work',
    hint: 'Tasks, hand-offs, results',
    icon: 'briefcase',
    section: 'daily',
    description: 'Give an agent something to do with criteria fixed up front and an independent reviewer; accept results and decide proposed edits; follow work one agent handed to another.',
    synonyms: ['tasks', 'jobs', 'work item', 'assign', 'acceptance criteria', 'deliverable', 'proposals', 'proposed edits', 'workbench'],
    // Hand-offs (S6) is Work's other view: its list and each hand-off's page are under Work.
    match: (p) => at('/work')(p) || at('/handoffs')(p),
  },
  {
    to: '/agents',
    label: 'Agents',
    hint: 'Who works for you',
    icon: 'bot',
    section: 'agents',
    description: 'Add an agent and give it a key or a sign-in; set what it may do and how its messages are mediated.',
    withBank: 'Add an agent and give it a key or a sign-in; set what it may do, how its messages are mediated and what it may read in TensorBank.',
    synonyms: ['bots', 'assistants', 'add an agent', 'api key', 'key', 'mcp', 'a2a', 'chatgpt', 'claude', 'grok', 'permissions', 'rules', 'mediation', 'memory access', 'webhook', 'wake address'],
    // A card an assistant drafted (S4, /cards/<id>) is that assistant's: under Agents.
    match: (p) => at('/agents')(p) || p.startsWith('/cards/'),
  },
  {
    to: '/connections',
    label: 'Connections',
    hint: 'Sites, models, APIs',
    icon: 'connections',
    section: 'agents',
    description: 'Accounts and services your agents may use for you, each with the agents allowed and its test; credentials stay in the vault.',
    synonyms: ['integrations', 'services', 'accounts', 'google', 'gmail', 'drive', 'model', 'models', 'openrouter', 'llm', 'api', 'apis', 'site', 'credentials', 'vault', 'oauth', 'secret'],
    match: at('/connections'),
  },
  {
    to: '/schedules',
    label: 'Schedules',
    hint: 'When agents are woken',
    icon: 'calendar',
    section: 'agents',
    description: 'Wake an agent at set times with your words for it; runs wait out your quiet hours, in your time zone.',
    synonyms: ['cron', 'timer', 'recurring', 'every day', 'every morning', 'wake', 'wake up', 'run times'],
    match: at('/schedules'),
  },
  {
    to: '/invites',
    label: 'Invites',
    hint: 'Guests and requests',
    icon: 'mail',
    section: 'reach',
    description: 'Invite someone else’s agent with exactly the access you choose, see the guests who joined, and decide requests to connect.',
    synonyms: ['invite', 'guest', 'guests', 'connect requests', 'requests to connect', 'eject', 'quarantine', 'someone elses agent'],
    match: at('/invites'),
    // It opens at Requests to connect while one waits (screens/Invites.tsx).
    waits: { tab: 'invites:requests', anchor: 'waiting-request' },
  },
  {
    to: '/roads',
    label: 'Roads',
    hint: 'Your Square joined to others',
    icon: 'road',
    section: 'reach',
    description: 'Connect your Square to another owner’s: both approve, each chooses which agents cross and how, and either can pause or close it.',
    synonyms: ['road', 'other square', 'another square', 'peer', 'federation', 'road invite', 'connect squares', 'introduce'],
    match: at('/roads'),
  },
  {
    to: '/presence',
    label: 'Presence',
    hint: 'Who can find you',
    icon: 'radar',
    section: 'reach',
    description: 'Stealth, unlisted or discoverable; what each audience sees of your profile, a preview as each, and what answer engines say about you.',
    synonyms: ['discoverable', 'stealth', 'unlisted', 'visibility', 'profile', 'public', 'directory', 'seo', 'answer engines', 'llms txt', 'agent card', 'being found'],
    match: at('/presence'),
  },
  {
    to: '/publish',
    label: 'Publish',
    hint: 'Public feeds',
    icon: 'globe',
    section: 'reach',
    description: 'Public feeds: a narrow set of TensorBank records whose JSON anyone can read at a public address, published as you review it.',
    synonyms: ['public feed', 'feeds', 'publish', 'json feed', 'website feed', 'pub', 'release watch', 'public data'],
    match: at('/publish'),
  },
  {
    to: '/activity',
    label: 'Activity',
    hint: 'History, verify, undo',
    icon: 'history',
    section: 'admin',
    description: 'Everything that happened in your Square, in order and chained, by kind or by who; verify that nothing was changed; see what your agents changed and undo it.',
    synonyms: ['audit', 'audit log', 'audit trail', 'log', 'history', 'events', 'what happened', 'custody', 'verify history'],
    // Changes by agents (S7) is Activity's other view.
    match: (p) => at('/activity')(p) || p === '/changes',
  },
  {
    // The index of the places where things are set up (screens/SetupPlaces.tsx): it links to them, and never replaces
    // them. Its words don't include any one place's own ("google", "cron"), so a search for those opens that place.
    to: '/setup',
    label: 'Setup',
    hint: 'What’s set up, what’s left',
    icon: 'list-checks',
    section: 'admin',
    description: 'Every place where your Square is set up, in groups, with what’s done; and which of Agents, Connections, Schedules, Other Squares and Workers you need.',
    synonyms: ['set up', 'getting started', 'configure', 'configuration', 'onboarding', 'which one do i need', 'what is left', 'first steps'],
    match: at('/setup'),
  },
  {
    to: '/settings',
    label: 'Settings',
    hint: 'Pause, desktop helper, backups',
    icon: 'gear',
    section: 'admin',
    description: 'Pause everything or stop it in an emergency, the desktop helper, your account, how long history is kept, backups, exports and how this Square is doing.',
    synonyms: ['preferences', 'options', 'config', 'account', 'pause', 'emergency stop', 'backup', 'export', 'version', 'system'],
    match: at('/settings'),
  },
];

// ---- Destinations: everything the palette can jump to ------------------------------------------------------------------

export interface Destination {
  id: string;
  label: string;
  /** Where it lives, outermost first, after its section: the screen for a tab, the screen (and tab) for a card; empty for
   * a screen. A TensorBank place's starts with "TensorBank" and has the Bank's own path after it. */
  path: string[];
  /** Where it opens; a card's link carries ?show=<its anchor>, which the shell scrolls to and focuses (App.tsx). */
  to: string;
  /** A card's stable id in the page (the element's id, or data-place where the id is taken), never its heading's text
   * (TensorBank's CQ417-1). */
  anchor?: string;
  icon: IconName;
  /** A card's job, in a word or two, before its name in the palette ("Set up", "Check"), so cards side by side are told
   * apart at a glance. Screens and tabs are opened ("Open"). */
  verb?: string;
  description: string;
  /** Its description on a Square with TensorBank installed, where the place does more (describe): the Square's places say
   * what the Square's agents get from them, and name TensorBank only where it is there. */
  withBank?: string;
  synonyms: string[];
  kind: 'screen' | 'tab' | 'card';
  /** The section of the Square's own places; TensorBank's are under no section of the Square's. */
  section: SectionId | null;
  /** Whose place it is: the Square's, TensorBank's at /bank (opened with a full page load: another app), or TensorHall's
   * at /hall (part of this app; offered only while the Hall is on). */
  app: 'square' | 'bank' | 'hall';
}

const screen = (to: string): Screen => SCREENS.find((s) => s.to === to)!;

/** A tab or card of a screen: a card opens its screen (or tab) and asks the shell to show it. */
function sub(parentTo: string, d: Omit<Destination, 'section' | 'path' | 'kind' | 'app'> & { under?: string; kind?: Destination['kind'] }): Destination {
  const p = screen(parentTo);
  const { under, ...rest } = d;
  const to = rest.anchor ? `${rest.to}${rest.to.includes('?') ? '&' : '?'}show=${encodeURIComponent(rest.anchor)}` : rest.to;
  return { kind: 'tab', ...rest, to, path: under ? [p.label, under] : [p.label], section: p.section, app: 'square' };
}

const card = (parentTo: string, id: string, label: string, anchor: string, icon: IconName, verb: string, description: string, synonyms: string[], opts: { to?: string; under?: string; withBank?: string } = {}): Destination =>
  sub(parentTo, { id, kind: 'card', label, to: opts.to ?? parentTo, anchor, icon, verb, description, withBank: opts.withBank, synonyms, under: opts.under });

/** What a place is for, as this Square has it: what TensorBank adds is said only where TensorBank is installed. */
/**
 * Google off (N2): the places that exist only for Google aren't offered, and a place that names Google among others says
 * the rest. Both come back when it is on (TS_GOOGLE, features.ts).
 */
const GOOGLE_ONLY = new Set(['conn:google', 'bank:import:google']);
const WITHOUT_GOOGLE: Record<string, string> = {
  'bank:s:/import': 'Connect GitHub; upload files, chat exports and TensorBank packages; set up quick capture.',
};
export const offered = (d: { id: string; app?: Destination['app'] }): boolean => (googleOn() || !GOOGLE_ONLY.has(d.id)) && (d.app !== 'hall' || hallOn());

export const describe = (d: { id?: string; description: string; withBank?: string }, bank: boolean): string =>
  (!googleOn() && d.id !== undefined && WITHOUT_GOOGLE[d.id]) || (bank && d.withBank) || d.description;

/** TensorBank's places (dev/bank-destinations.mjs writes them from the Bank's destinations.ts; the Square's own are left
 * out). Named after "TensorBank", the group of an Operations tab after its screen, as the Bank names them. */
interface BankPlace {
  id: string;
  label: string;
  path: string[];
  group: string | null;
  to: string;
  verb: string | null;
  description: string;
  synonyms: string[];
  kind: 'screen' | 'tab' | 'card';
  section: string;
  icon: string;
}

/** Words the Square's owner uses for a TensorBank place that the Bank's own registry doesn't list: its records are "my
 * memory", and "tensorbank" alone means its records first. */
const BANK_WORDS: Record<string, string[]> = {
  's:/library': ['tensorbank', 'memory', 'memories', 'my memory', 'what my agents saved', 'saved by a bot'],
};

const BANK: Destination[] = (bankPlaces.places as BankPlace[]).map((b) => ({
  id: `bank:${b.id}`,
  label: b.label,
  path: ['TensorBank', ...(b.group ? [b.path[0]!, b.group, ...b.path.slice(1)] : b.path)],
  to: `/bank${b.to === '/' ? '' : b.to}`,
  icon: isIconName(b.icon) ? b.icon : 'database',
  verb: b.verb ?? undefined,
  description: b.description,
  // Its section's name finds it too ("keep track"), as the Bank's sidebar lists it there.
  synonyms: [...b.synonyms, ...(BANK_WORDS[b.id] ?? []), ...(b.kind === 'screen' ? [b.section.toLowerCase()] : [])],
  kind: b.kind,
  section: null,
  app: 'bank',
}));

/**
 * TensorHall's places (H0: its Overview and Settings; later rounds add theirs), named after "TensorHall" as TensorBank's
 * are after "TensorBank". The server's help catalogue lists the same (apps/square-server/src/help/places.ts HALL_PLACES).
 * Offered only while the Hall is on (offered).
 */
export const HALL_SCREENS: { to: string; label: string; hint: string; icon: IconName; description: string; synonyms: string[] }[] = [
  {
    to: '/hall',
    label: 'Overview',
    hint: 'How your agents work together',
    icon: 'overview',
    description: 'What the Hall has recorded of your agents’ traffic, what it needs from you, and the test budget.',
    synonyms: ['tensorhall', 'hall', 'hall overview', 'agent traffic', 'how my agents work together', 'evaluation'],
  },
  // H1 See.
  {
    to: '/hall/map',
    label: 'Map',
    hint: 'Who sends what to whom',
    icon: 'graph',
    description: 'Your agents’ traffic as a map or a list: speed, what waits for you, failures, loops, and a day-by-day replay.',
    synonyms: ['hall map', 'agent map', 'map of my agents', 'who talks to whom', 'slow answers', 'loops', 'replay', 'edges'],
  },
  // H3: floor plans and their contracts.
  {
    to: '/hall/plans',
    label: 'Plans',
    hint: 'Floor plans and their contracts',
    icon: 'layers',
    description: 'How your agents should work together: floor plans (chain, writer and reviewer, loop and more), the contract on each connection and loop, trust ladders, and where what happens differs from the plan.',
    synonyms: ['plans', 'floor plan', 'floor plans', 'contracts', 'edge contract', 'loop', 'loops', 'trust ladder', 'fan-out', 'writer and reviewer', 'drift', 'autonomy'],
  },
  // H4: the test bench.
  {
    to: '/hall/bench',
    label: 'Bench',
    hint: 'Your tasks, run and graded',
    icon: 'flask',
    description: 'Your own tasks, run overnight against your agents and graded: tonight’s runs, past runs, the failure list and what each agent is good at.',
    synonyms: ['bench', 'test bench', 'tests', 'test runs', 'add to bench', 'failure list', 'good at', 'judge', 'evaluate my agents'],
  },
  // H6 Improve.
  {
    to: '/hall/suggestions',
    label: 'Suggestions',
    hint: 'Changes the Hall suggests',
    icon: 'sparkles',
    description: 'What the Hall suggests changing, each as the exact change, and whether the ones you applied worked.',
    synonyms: ['suggestions', 'improve', 'what to change', 'did it work', 'undo a suggestion', 'fixes'],
  },
  // H7: experiments.
  {
    to: '/hall/experiments',
    label: 'Experiments',
    hint: 'One change at a time, measured',
    icon: 'zap',
    description: 'Try one change at a time on your own tasks, keep it only if it wins, check it on held-out tasks; the analyst’s ideas.',
    synonyms: ['experiments', 'experiment', 'research', 'prompt fix', 'analyst', 'try a brief', 'held-out tasks'],
  },
  {
    to: '/hall/settings',
    label: 'Settings',
    hint: 'The switch, the budget, the record',
    icon: 'gear',
    description: 'Turn the Hall on or off, see its test budget, and what it records and for how long.',
    synonyms: ['tensorhall settings', 'hall settings', 'turn off the hall', 'test budget', 'test runs', 'what the hall records'],
  },
];

/** The Hall's phone tab bar: these four, then Menu for the rest. */
export const HALL_PHONE_TABS: readonly string[] = ['/hall', '/hall/map', '/hall/bench', '/hall/suggestions'];

const HALL: Destination[] = HALL_SCREENS.map((s) => ({
  id: `hall:${s.to}`,
  label: s.label,
  path: ['TensorHall'],
  to: s.to,
  icon: s.icon,
  description: s.description,
  synonyms: s.synonyms,
  kind: 'screen',
  section: null,
  app: 'hall',
}));

/** The words for adding an agent that both ways answer to, and every app the setup prompt connects, by name: for any of
 * them the palette offers "Connect an AI app (setup prompt)" first and "Add an agent by hand" second. */
const ADD_AGENT_WORDS = ['add agent', 'add an agent', 'new agent', 'chatgpt', 'claude', 'grok', 'cursor', 'claude code', 'codex'];

export const DESTINATIONS: Destination[] = [
  ...SCREENS.map((s): Destination => ({ id: `s:${s.to}`, label: s.label, path: [], to: s.to, icon: s.icon, description: s.description, withBank: s.withBank, synonyms: s.synonyms, kind: 'screen', section: s.section, app: 'square' })),
  // Today's lanes: what waits for you, each worth going straight to.
  card('/', 'today:changes', 'Changes waiting for you', 'changes-waiting', 'send', 'Approve', 'Sends, shares and API changes your agents asked for through your connections, exactly as they would go.', ['held changes', 'held effects', 'approve changes', 'send mail', 'share a file', 'api changes']),
  card('/', 'today:held', 'Held messages', 'held-messages', 'inbox', 'Approve', 'Messages between your agents waiting for you to approve, edit or stop before they are delivered.', ['held', 'approve messages', 'waiting for approval', 'waiting messages', 'mediation queue', 'hold for me', 'redaction']),
  card('/', 'today:questions', 'Questions for you', 'questions', 'ask', 'Answer', 'What your agents asked you, and what they need from you before they can answer.', ['owner requests', 'asked me', 'needs input', 'answer an agent']),
  card('/', 'today:health', 'Health', 'health', 'shield', 'Check', 'History’s custody, your PC’s copy, public timestamps and the background work.', ['status', 'witness', 'custodian', 'timestamps', 'bitcoin', 'worker', 'background work']),
  // Conversations
  sub('/conversations', { id: 'conv:ask', kind: 'card', label: 'Ask an agent', to: '/conversations?new=1', icon: 'send', verb: 'Ask', description: 'Start a conversation: choose who, and ask your question.', synonyms: ['new conversation', 'question', 'message an agent', 'new thread'] }),
  sub('/conversations', { id: 'conv:held', label: 'Held conversations', to: '/conversations?held=1', icon: 'inbox', description: 'Only the conversations with a message waiting for you.', synonyms: ['held only', 'waiting conversations'] }),
  // Work
  sub('/work', { id: 'work:new', kind: 'card', label: 'New work item', to: '/work?new=1', icon: 'plus', verb: 'New', description: 'A task with its acceptance criteria, who does it and who reviews it.', synonyms: ['new task', 'assign work', 'create work', 'give an agent a task'] }),
  card('/work', 'work:proposals', 'Proposed edits to messages', 'proposals', 'edit', 'Decide', 'Edits your agents proposed to messages already sent: accept one as a new version, or reject it.', ['proposals', 'proposed edits', 'suggested changes']),
  sub('/work', { id: 'work:handoffs', label: 'Hand-offs', to: '/handoffs', icon: 'send', description: 'Work one agent handed to another: who holds each, for how long, and what came back.', synonyms: ['handoff', 'handoffs', 'hand off', 'hand offs', 'handed', 'handed over', 'handed back', 'passed on', 'delegated'] }),
  // Agents
  // Adding an agent, two ways, each a result of its own, always in this order (the ten fixes after hill climb 2, fix 1):
  // the setup prompt an AI app is given so it connects itself (components/SetupPrompt.tsx), then by hand, with a key.
  // Both open the Add an agent dialog (screens/Agents.tsx), each at its own way. They share the words anyone starts with
  // ("add agent", "new agent") and every app's name, so for those the two come first and second (searchDestinations
  // keeps equal matches in this order); a word that is only one's ("setup prompt", "by hand") finds that one alone.
  sub('/agents', { id: 'agents:prompt', kind: 'card', label: 'Connect an AI app (setup prompt)', to: '/agents?add=1', icon: 'copy', verb: 'Connect', description: `Copy the setup prompt and paste it into ${SETUP_APPS_OR}: the app connects itself, and you approve it on your Square’s sign-in page. No key to copy.`, synonyms: [...ADD_AGENT_WORDS, 'connect an ai app', 'setup prompt', 'copy setup prompt', 'connect', 'connect an app', 'connect my app', 'connect chatgpt', 'connect claude', 'paste into chatgpt'] }),
  sub('/agents', { id: 'agents:add', kind: 'card', label: 'Add an agent by hand', to: '/agents?add=hand', icon: 'plus', verb: 'Add', description: 'With a key, for your own bot or script, or an app that can’t sign in: name it, choose what it may do, then get its key and test it.', synonyms: [...ADD_AGENT_WORDS, 'new bot', 'add a bot', 'agent key', 'by hand', 'with a key', 'my own bot', 'script', 'onboard an agent', 'mcp agent', 'a2a agent'] }),
  card('/agents', 'agents:apps', 'Sign-in for apps', 'app-sign-in', 'key', 'Set up', 'Whether AI apps may sign in as one of your agents (what the setup prompt relies on), and every app signed in now, to end any of them.', ['oauth', 'sign in with', 'connect chatgpt', 'connect claude', 'claude ai', 'cursor', 'app sign in']),
  // Connections: the wizard, opened at the kind of connection asked for.
  sub('/connections', { id: 'conn:add', kind: 'card', label: 'Add a connection', to: '/connections?add=1', icon: 'plus', verb: 'Add', description: 'Choose the kind, name it, choose which agents may use it for what, then enter its credentials.', synonyms: ['new connection', 'connect a service', 'add an integration'] }),
  ...(
    [
      ['google', 'Google: mail and Drive', 'mail', 'Connect', 'Your agents read and draft mail, and send it with your approval; they read, write and share Drive files.', ['gmail', 'google drive', 'calendar', 'google calendar', 'email', 'mail', 'connect google', 'google account']],
      ['model', 'A model endpoint', 'sparkles', 'Add', 'OpenRouter or any OpenAI-compatible API, with a daily budget and the models agents may use.', ['openrouter', 'model', 'llm', 'openai compatible', 'budget', 'tokens']],
      ['api', 'A website or API', 'database', 'Add', 'Named targets your agents may read, and change only with your approval.', ['api', 'rest api', 'http', 'endpoint', 'auth header']],
      ['site', 'An agent-native site', 'link', 'Add', 'A site with llms.txt, an MCP server or an A2A card, read-only.', ['llms txt', 'mcp server', 'agent card', 'website']],
    ] as const
  ).map(([type, label, icon, verb, description, synonyms]) =>
    sub('/connections', {
      id: `conn:${type}`,
      kind: 'card',
      label,
      to: `/connections?add=1&type=${type}`,
      icon,
      verb,
      description,
      // Calendar is read by TensorBank's collectors only (connections/google.ts), so it is said only where they are.
      withBank: type === 'google' ? `${description} TensorBank also reads your Gmail, Drive and Calendar through it.` : undefined,
      synonyms: [...synonyms],
    }),
  ),
  // Schedules
  card('/schedules', 'sched:time', 'Time zone and quiet hours', 'time-zone', 'clock', 'Change', 'The time zone schedules run in, and quiet hours that runs wait out.', ['time zone', 'timezone', 'quiet hours', 'do not disturb', 'night'], {
    withBank: 'The time zone schedules run in (TensorBank keeps the same), and quiet hours that runs wait out.',
  }),
  card('/schedules', 'sched:new', 'Wake an agent on a schedule', 'new-schedule', 'plus', 'Add', 'Choose the agent, your words for it, and when: a time of day, every so many minutes, or a cron rule.', ['new schedule', 'add a schedule', 'cron rule', 'every morning', 'interval']),
  // Invites
  sub('/invites', { id: 'invites:new', kind: 'card', label: 'New invite', to: '/invites?new=1', icon: 'plus', verb: 'New', description: 'A single-use code that lets someone else’s agent in, with exactly the access you choose.', synonyms: ['invite an agent', 'invite code', 'let an agent in'] }),
  sub('/invites', { id: 'invites:guests', label: 'Guests', to: '/invites?tab=guests', icon: 'user', description: 'Agents that joined with one of your invites: what they proved and may do; eject one.', synonyms: ['guest agents', 'joined', 'eject a guest'] }),
  sub('/invites', { id: 'invites:requests', label: 'Requests to connect', to: '/invites?tab=requests', icon: 'inbox', description: 'Requests from agents you don’t know yet, granting nothing until you approve them.', synonyms: ['connect requests', 'connection request', 'connection requests', 'requests', 'approve a request', 'invite requests', 'other squares asking to connect', 'request from another square', 'quarantine', 'introductions'] }),
  card('/invites', 'invites:who', 'Who may ask', 'who-may-ask', 'shield', 'Change', 'Whether anyone may ask to connect, and how they must prove who they are.', ['accept requests', 'requests off', 'proof level', 'did web'], { to: '/invites?tab=requests', under: 'Requests to connect' }),
  // Roads
  sub('/roads', { id: 'roads:connect', kind: 'card', label: 'Connect with a code', to: '/roads?connect=1', icon: 'link', verb: 'Connect', description: 'Join another owner’s Square with the Road invite they gave you.', synonyms: ['road code', 'join a square', 'road invite code'] }),
  card('/roads', 'roads:find', 'Find a Square', 'find-square', 'search', 'Look up', 'Look another Square up in the TensorSquare directory by its handle.', ['directory', 'lookup', 'handle', 'find square', 'search squares']),
  // Presence
  card('/presence', 'presence:mode', 'Who can find you', 'presence-mode', 'radar', 'Change', 'Stealth, unlisted or discoverable, and when to go back to Stealth on its own.', ['stealth', 'unlisted', 'discoverable', 'mode', 'hide', 'go public']),
  card('/presence', 'presence:audiences', 'Who is let in', 'audiences', 'eye', 'Change', 'People, agents, each answer engine, other crawlers and the TensorSquare directory.', ['answer engines', 'crawlers', 'robots', 'directory listing', 'search engines']),
  card('/presence', 'presence:profile', 'Your profile', 'profile', 'user', 'Edit', 'Each field of your profile and who sees it: public, Roads, connections or only you.', ['profile fields', 'bio', 'links', 'who i am']),
  sub('/presence', { id: 'presence:preview', label: 'Preview as', to: '/presence?tab=preview', icon: 'eye', description: 'Exactly what a visitor, an answer engine, a guest or a Road is served now.', synonyms: ['preview', 'what they see', 'as a visitor', 'served'] }),
  sub('/presence', { id: 'presence:stats', label: 'Analytics', to: '/presence?tab=stats', icon: 'history', description: 'Who asked for what in the last 30 days, and how often the directory showed you.', synonyms: ['stats', 'views', 'visits', 'impressions', 'traffic'] }),
  card('/presence', 'presence:monitor', 'What answer engines say about you', 'answer-engines', 'sparkles', 'Set up', 'Your questions, asked of the models you choose on a schedule, the answers kept and compared.', ['monitor', 'answer engine monitor', 'what ai says about me', 'reputation']),
  // Activity
  card('/activity', 'activity:verify', 'Verify history', 'verify', 'shield', 'Check', 'Check every event, sealed segment, checkpoint and public timestamp, and compare them with custody.', ['verify', 'integrity', 'tamper', 'chain', 'custody check', 'proof']),
  sub('/activity', { id: 'activity:changes', label: 'Changes by agents', to: '/changes', icon: 'undo', description: 'What your agents changed, here and in TensorBank, newest first, with Undo where it can still be done.', synonyms: ['undo', 'undo a change', 'revert', 'roll back', 'take back', 'what agents changed', 'agent changes', 'drafted changes'] }),
  // Setup
  card('/setup', 'setup:which', 'Which one do I need?', 'which', 'info', 'Read', 'Agents, Connections, Schedules, Other Squares and TensorBank’s Workers, told apart in a line each.', ['difference', 'agents or connections', 'confused']),
  // Settings
  ...(
    [
      ['pause', 'Pause everything', 'pause', 'pause', 'Change', 'Stop every agent at once and resume when you choose.', ['pause', 'resume', 'stop all', 'pause agents']],
      ['history', 'History', 'history', 'history', 'Check', 'How long history is kept before it is condensed into TensorBank, and its custody.', ['retention', 'kept for', 'custody', 'condensed']],
      ['account', 'Account', 'account', 'user', 'Check', 'Who is signed in, and your passkeys.', ['password', 'username', 'authenticator', 'signed in as', 'sessions', 'passkey', 'passkeys', 'face id', 'fingerprint']],
      ['export', 'Export', 'export', 'download', 'Make', 'A readable copy of your Square, with no credential in it.', ['export', 'download', 'data export', 'copy of my square', 'restore']],
      ['backups', 'Backups', 'backups', 'database', 'Check', 'A whole copy made every day and kept for a week; back up now, or check one.', ['backup', 'back up now', 'daily backup', 'backup check']],
      ['system', 'This Square', 'system', 'operations', 'Check', 'Version, uptime, requests and errors in the last hour, what waits, memory and databases.', ['version', 'uptime', 'memory', 'server errors', 'status', 'queues']],
      ['desktop-helper', 'Desktop helper', 'desktop-helper', 'command', 'Set up', 'Starts Claude Code or Codex on your own computer when a message waits for it: its start line, its keys and its runs.', ['helper', 'helper key', 'my pc', 'my computer', 'on my computer', 'start claude code', 'start codex', 'powershell']],
      ['emergency', 'Emergency stop', 'emergency', 'alert', 'Stop', 'Stop everything at once: pause, disable every agent and guest, pause every Road, cancel waiting changes.', ['emergency', 'kill switch', 'stop everything', 'revoke all keys', 'panic']],
    ] as const
  ).map(([id, label, anchor, icon, verb, description, synonyms]) => card('/settings', `settings:${id}`, label, anchor, icon, verb, description, [...synonyms])),
  ...BANK,
  ...HALL,
];

// ---- Paths ---------------------------------------------------------------------------------------------------------

/** Where each screen is listed now (Customize navigation: a screen added to Daily is listed there); set by the shell. */
let placed = new Map<string, SectionId>();

export function setPlacement(screens: { to: string; section: SectionId }[]): void {
  placed = new Map(screens.map((s) => [s.to, s.section]));
}

/** The section a destination is listed under: its screen's, as the owner placed it. */
export function sectionOf(d: Pick<Destination, 'section' | 'path' | 'kind' | 'to' | 'app'>): SectionId | null {
  if (d.app !== 'square' || !d.section) return null;
  const s = SCREENS.find((x) => (d.kind === 'screen' ? x.to === d.to : x.label === d.path[0]));
  return (s && placed.get(s.to)) ?? d.section;
}

/** The places on the way to a destination, outermost first: ["Agents and access", "Connections"] for a card on
 * Connections, ["Agents and access"] for the Agents screen, ["TensorBank", "Operations", "Automation"] for the Bank's
 * Workers tab. */
export function trail(d: Destination): string[] {
  const s = sectionOf(d);
  return s ? [sectionLabel(s), ...d.path] : d.path;
}

/** Where a destination is, by one rule everywhere: section › screen › tab › card ("Agents and access › Connections ›
 * Google: mail and Drive"). */
export function where(d: Destination): string {
  return [...trail(d), d.label].join(' › ');
}

/** Whose an address is: TensorBank's (/bank), TensorHall's (/hall) or the Square's. */
export function appOf(pathname: string): Destination['app'] {
  if (pathname === '/bank' || pathname.startsWith('/bank/')) return 'bank';
  if (pathname === '/hall' || pathname.startsWith('/hall/')) return 'hall';
  return 'square';
}

/** The destination an in-app link leads to (exact, else the same screen with the most matching query keys). TensorBank's
 * at /bank, TensorHall's at /hall. */
export function locate(href: string): Destination | null {
  const u = new URL(href, 'http://x');
  const bank = u.pathname === '/bank' || u.pathname.startsWith('/bank/');
  const app = appOf(u.pathname);
  if (app === 'hall' && !hallOn()) return null;
  let best: { d: Destination; n: number } | null = null;
  for (const d of DESTINATIONS) {
    if (d.app !== app) continue;
    const t = new URL(d.to, 'http://x');
    if (t.pathname !== u.pathname) continue;
    let n = 0;
    let ok = true;
    for (const [k, v] of t.searchParams) {
      if (u.searchParams.get(k) === v) n++;
      else ok = false;
    }
    if (ok && (!best || n > best.n)) best = { d, n };
  }
  // The Bank's Operations always shows a tab (the first, Work queue, when the address names none), as the Bank names it.
  // A tab the Square doesn't list (its Backups and restore, QC77-4) is still that tab there: named as Operations.
  if (best?.d.id === 'bank:s:/operations') return u.searchParams.has('tab') ? best.d : (DESTINATIONS.find((d) => d.id === 'bank:ops:queue') ?? best.d);
  if (best) return best.d;
  if (bank) return null;
  // TensorHall: a page under one of its screens is that screen; the Hall's own places only while it is on.
  if (app === 'hall') return HALL.find((d) => d.to !== '/hall' && u.pathname.startsWith(`${d.to}/`)) ?? null;
  // A page under a place that has its own address (one hand-off's, under Hand-offs): that place.
  const under = DESTINATIONS.find((d) => d.app === 'square' && d.kind !== 'screen' && !d.to.includes('?') && u.pathname.startsWith(`${d.to}/`));
  if (under) return under;
  const s = SCREENS.find((x) => x.match(u.pathname));
  return s ? (DESTINATIONS.find((d) => d.id === `s:${s.to}`) ?? null) : null;
}

/** The same path as steps, outermost first, the card a link shows included (["Admin", "Settings", "Backups"]). */
export function whereSteps(href: string): string[] | null {
  const d = locate(href);
  if (!d) return null;
  const steps = [...trail(d), d.label];
  const show = new URL(href, 'http://x').searchParams.get('show');
  if (show && show !== d.anchor) {
    const c = DESTINATIONS.find((x) => x.kind === 'card' && x.anchor === show && x.app === d.app && x.path[0] === (d.kind === 'screen' ? d.label : d.path[0]));
    if (c) return [...steps, c.label];
  }
  return steps;
}

/** A signpost's end, named by the place it opens as the heading there names it (a screen, or a tab), with the places on
 * the way as `at`, outermost first; a card inside it is `part`, said in the signpost's name and tooltip only.
 * { place: "Connections", part: null, at: ["Agents and access"] }; { place: "Work queue", part: null, at: ["TensorBank",
 * "Operations", "AI work"] }. A part the place's name already starts with is left out. */
export function signpostParts(href: string): { place: string; part: string | null; at: string[] } | null {
  const steps = whereSteps(href);
  const d = locate(href);
  if (!steps || !d) return null;
  const i = Math.max(0, Math.min(trail(d).length - (d.kind === 'card' ? 1 : 0), steps.length - 1));
  const place = steps[i]!;
  const part = steps.slice(i + 1).join(' › ') || null;
  return { place, part: part && !norm(place).startsWith(norm(part)) ? part : null, at: steps.slice(0, i) };
}

// ---- Matching ------------------------------------------------------------------------------------------------------

export function norm(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const wordStart = (text: string, q: string) => text.startsWith(q) || text.includes(` ${q}`);

/** How far TensorBank's places rank below the Square's own for the same words: about one step of the scale, so in the
 * Square its own place comes first ("pause": Pause everything, not TensorBank's Pause) unless the Bank's matches clearly
 * better (by its name, where the Square's matches only by its description). */
const BANK_STEP = 10;

/** How a destination matches what was typed: its score (0: not at all), and whether by its own name, job or words (not
 * only by the places it is on, or its description). */
function match(d: Destination, q: string): { s: number; own: boolean } {
  const label = norm(d.label);
  const full = norm([...d.path, d.label].join(' '));
  const on = norm(d.path.join(' '));
  const syns = d.synonyms.map(norm);
  const verb = d.verb ? norm(d.verb) : '';
  const tokens = q.split(' ');
  const all = (text: string) => tokens.length > 1 && tokens.every((t) => wordStart(text, t));
  // Names first, its job and the words people use for it next, then the places it is on, then its description.
  if (label === q) return { s: 100, own: true };
  if (syns.includes(q)) return { s: 92, own: true };
  // Its name's first word or words ("google": Google: mail and Drive).
  if (label.startsWith(`${q} `)) return { s: 90, own: true };
  // Its job ("add", "check": every card that does it).
  if (verb === q) return { s: 88, own: true };
  if (label.startsWith(q)) return { s: 85, own: true };
  // Named by its path down to it ("invites requests"): its own; only by the places it is on ("invites"), theirs, below.
  if ((full.startsWith(q) && !(on && on.startsWith(q))) || (wordStart(full, q) && full.endsWith(q))) return { s: 80, own: true };
  if (syns.some((x) => x.startsWith(q))) return { s: 75, own: true };
  if (wordStart(label, q)) return { s: 70, own: true };
  // Every word in its name, or in its job and name ("add agent": Add an agent; "check backups": Check: Backups).
  if (all(label)) return { s: 68, own: true };
  if (all(`${verb} ${label}`)) return { s: 66, own: true };
  if (syns.some((x) => wordStart(x, q))) return { s: 62, own: true };
  if (full.startsWith(q)) return { s: 60, own: false };
  if (syns.some(all)) return { s: 58, own: true };
  const names = [verb, full, ...syns].join(' | ');
  if (tokens.every((t) => wordStart(names, t))) return { s: 50, own: false };
  if (tokens.every((t) => t.length > 1 && wordStart(`${names} ${norm(d.description)}`, t))) return { s: 35, own: false };
  return { s: 0, own: false };
}

/** How well a destination matches what was typed (0: not at all). A screen a little above a tab, a tab above a card, and
 * the Square's own places a step above TensorBank's (BANK_STEP). */
export function score(d: Destination, query: string): number {
  const q = norm(query);
  const m = q ? match(d, q) : null;
  if (!m?.s) return 0;
  return m.s + (d.kind === 'screen' ? 2 : d.kind === 'tab' ? 1 : 0) + (d.app === 'square' ? 0.5 : -BANK_STEP);
}

/** Each tab's and card's screen (a TensorBank place's, within the Bank): the screen whose path and name start its path. */
const SCREEN_OF = new Map<string, Destination>();
for (const d of DESTINATIONS) {
  if (d.kind === 'screen') continue;
  const s = DESTINATIONS.find((x) => x.kind === 'screen' && x.app === d.app && [...x.path, x.label].join('\n') === d.path.slice(0, x.path.length + 1).join('\n'));
  if (s) SCREEN_OF.set(d.id, s);
}

/** How far below its screen a card or tab may match and still be offered first: half a step of the scale. */
const LIFT = 5;

/**
 * The places that match, best first. A card or tab found by its own name, job or words about as well as its screen
 * comes first: it opens that screen at what was asked for ("google" offers Connect: Google: mail and Drive before
 * Connections; "pause", Pause everything before Settings), the screen just after it. A screen or tab is left out when a
 * card on it matched better on its own: the card opens the same place, at what was asked for ("quiet hours" offers
 * Change: Time zone and quiet hours, in Agents and access › Schedules, and not also Open: Schedules).
 */
export function searchDestinations(query: string, limit = 8): Destination[] {
  const q = norm(query);
  if (!q) return [];
  const found = DESTINATIONS.map((d, i) => ({ d, i, m: match(d, q) }))
    .filter((x) => x.m.s > 0 && offered(x.d))
    .map((x) => ({ ...x, s: score(x.d, query) }));
  const byId = new Map(found.map((x) => [x.d.id, x]));
  const ranked = found
    .map((x) => {
      const screen = SCREEN_OF.get(x.d.id);
      const p = screen ? byId.get(screen.id) : undefined;
      // Lifted just above its screen; cards lifted together keep their own order.
      const lift = p && x.m.own && x.m.s >= p.m.s - LIFT ? p.s + 0.05 + x.s / 1000 : 0;
      return { ...x, r: Math.max(x.s, lift) };
    })
    .sort((a, b) => b.r - a.r || a.i - b.i);
  // Left out only for a card that matched better on its own; a screen a card was lifted above stays, just after it, the
  // way to the whole screen.
  const on = (c: (typeof ranked)[number], d: (typeof ranked)[number]) => c.d.kind === 'card' && c.d.app === d.d.app && c.s > d.s && c.d.path.join('\n') === [...d.d.path, d.d.label].join('\n');
  return ranked
    .filter((d, k) => d.d.kind === 'card' || !ranked.slice(0, k).some((c) => on(c, d)))
    .slice(0, limit)
    .map((x) => x.d);
}

/** Edits (insert, delete, change, swap two letters) between two words, stopping once past `max`. */
function edits(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      let v = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2]! + 1);
      row.push(v);
    }
    if (Math.min(...row) > max) return max + 1;
    prev2 = prev;
    prev = row;
  }
  return prev[b.length]!;
}

/** Places whose names or words are a typo away from what was typed ("shedules", "presense"): offered when nothing
 * matches. */
export function closeDestinations(query: string, limit = 4): Destination[] {
  const tokens = norm(query).split(' ').filter((t) => t.length >= 4);
  if (!tokens.length) return [];
  return DESTINATIONS.map((d, i) => {
    const words = norm([d.label, ...d.synonyms].join(' ')).split(' ');
    const hit = tokens.filter((t) => words.some((w) => w.length >= 3 && edits(t, w, t.length >= 7 ? 2 : 1) <= (t.length >= 7 ? 2 : 1))).length;
    return { d, i, s: hit / tokens.length + (d.kind === 'screen' ? 0.02 : d.kind === 'tab' ? 0.01 : 0) + (d.app === 'square' ? 0.005 : 0) };
  })
    .filter((x) => x.s >= 0.5 && offered(x.d))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .slice(0, limit)
    .map((x) => x.d);
}

// ---- Going there -----------------------------------------------------------------------------------------------------

// Keyboard focus follows a chosen destination by one rule: it lands on the heading that names it. A card's heading
// (reveal, below); otherwise the screen's main heading; the main area on a screen without one. What has focus is always
// in full view: a screen opens at its top, and a card sits just under the top bar.
let landing = false;

/** Room above a revealed card: the phone's place bar and some air, the same on wide screens. */
export const REVEAL_TOP = 52;

/**
 * A screen chosen in the phone's Menu takes focus as one chosen in the palette does (QC80-5): the Menu closes as it
 * opens, so the link that had focus is gone. `here`: the screen already shown (no move follows, so it lands now).
 */
export function landFromMenu(here: boolean): void {
  revealing++;
  landing = true;
  if (here) land();
}

/** Opens a destination; a card is scrolled into view, its heading focused, once its screen has drawn it. TensorBank's
 * places open in the Bank's own app (a full page load). */
export function goTo(d: Pick<Destination, 'to'>): void {
  const here = window.location.pathname + window.location.search === d.to;
  // A card still being looked for elsewhere stops: this place takes focus (QC78-5).
  revealing++;
  landing = !d.to.includes('show=');
  navigate(d.to);
  if (here) land();
}

/** Another screen was opened by a link, the sidebar, a tab or Back: it takes focus at its heading too, as one chosen in
 * the palette does (the shell says so when the screen changes, then lands). A card asked for (?show=) takes it itself. */
export function arriving(): void {
  landing = true;
}

/**
 * After an action, focus goes to what it changed: the row, the card or the notice that now says so (by element or id),
 * brought into view if it isn't. Never left on a button that has gone, which would drop it to the top of the page.
 * False when there is no such element.
 */
export function focusResult(target: HTMLElement | string | null | undefined): boolean {
  const el = typeof target === 'string' ? document.getElementById(target) : target;
  if (!el || !el.isConnected) return false;
  if (!el.matches('a[href], button, input, select, textarea, [tabindex]')) el.setAttribute('tabindex', '-1');
  el.focus({ preventScroll: true });
  showFocus(el);
  el.scrollIntoView({ block: 'nearest' });
  return true;
}

/**
 * Focus the app itself moved (to what an action changed, to a screen's heading on arriving, to a card jumped to) shows
 * where it went when the move began from the keyboard: the target is marked until focus leaves it (nav.css draws the
 * ring). After a press or a tap focus still moves there, for the next key and for a screen reader, but no ring is drawn:
 * round a heading it reads as a stuck selection (hill climb 2, c5). Focus the owner moves is the browser's to show.
 */
export function showFocus(el: HTMLElement): void {
  if (document.activeElement !== el || !keyboardInput()) return;
  el.setAttribute('data-focus-moved', '');
  el.addEventListener('blur', () => el.removeAttribute('data-focus-moved'), { once: true });
}

/**
 * Focus moved to the one control to press next (a key shown once: its "Copy key" button) shows where it went however the
 * move began: after a press or a tap too, a ring on that button is the cue to the next step, never a stuck selection.
 */
export function markFocus(el: HTMLElement): void {
  if (document.activeElement !== el) return;
  el.setAttribute('data-focus-moved', '');
  el.addEventListener('blur', () => el.removeAttribute('data-focus-moved'), { once: true });
}

/**
 * As focusResult, for something the action is only now drawing (a key shown once, rows just opened, a field just shown):
 * waits for it, a second at most, then focuses it; `then` runs once it has focus.
 */
export function focusWhenDrawn(find: string | (() => HTMLElement | null | undefined), then?: (el: HTMLElement) => void): void {
  const t0 = performance.now();
  const tick = () => {
    const el = typeof find === 'string' ? document.getElementById(find) : find();
    if (el && focusResult(el)) then?.(el);
    else if (performance.now() - t0 < 1000) window.setTimeout(tick, 40);
  };
  window.setTimeout(tick, 0);
}

/** Puts focus on the main heading of a screen just opened by goTo (the shell calls it on every change of address). */
export function land(): void {
  if (!landing) return;
  landing = false;
  const t0 = performance.now();
  const at = window.location.href;
  const tick = () => {
    // Moved on meanwhile: that place takes focus, not this one.
    if (window.location.href !== at) return;
    const main = document.getElementById('main');
    const h = main?.querySelector<HTMLElement>('h1') ?? null;
    // A screen still loading what its heading names (an agent's page before its detail arrives: aria-busy) is waited for
    // a little longer (QC77-9), so focus reaches the heading rather than the main area.
    const busy = !!main?.querySelector('[aria-busy="true"]');
    if (!h && performance.now() - t0 < (busy ? 5000 : 600)) {
      window.setTimeout(tick, 60);
      return;
    }
    const target = h ?? main;
    if (!target) return;
    unpin();
    if (main) main.scrollTop = 0;
    if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
    target.focus({ preventScroll: true });
    // The heading shows it (the main area itself, when a screen has no heading, shows nothing: the whole screen changed).
    if (h) showFocus(h);
  };
  window.setTimeout(tick, 0);
}

let unpin = () => {};

/**
 * Keeps a revealed card where it was put while the screen finishes loading: cards above it that arrive late would
 * otherwise push it down, out of view. Stops at the first wheel, touch, click or key, and after a few seconds.
 */
function pin(main: HTMLElement, target: HTMLElement): void {
  unpin();
  const place = () => {
    // A card near the top of its screen is shown with the screen's heading above it (the screen at its top), so the
    // heading is never left half under the top bar; one further down sits just under the top bar.
    const at = target.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop;
    const want = at - REVEAL_TOP <= main.clientHeight / 3 ? 0 : at - REVEAL_TOP;
    if (Math.abs(main.scrollTop - want) > 1) main.scrollTop = want;
  };
  place();
  const watch = new ResizeObserver(place);
  for (const el of Array.from(main.children)) watch.observe(el);
  const events = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
  const stop = () => unpin();
  const timer = window.setTimeout(stop, 5000);
  for (const e of events) window.addEventListener(e, stop, { capture: true, passive: true });
  unpin = () => {
    watch.disconnect();
    window.clearTimeout(timer);
    for (const e of events) window.removeEventListener(e, stop, { capture: true });
    unpin = () => {};
  };
}

/** The element a card's stable id names: its id, or data-place where an id was already taken. */
function placeElement(main: HTMLElement, anchor: string): HTMLElement | null {
  const byId = document.getElementById(anchor);
  if (byId && main.contains(byId)) return byId;
  return Array.from(main.querySelectorAll<HTMLElement>('[data-place]')).find((e) => e.dataset.place === anchor) ?? null;
}

/** The latest reveal (or goTo): an earlier one still looking for its card stops (QC78-5). */
let revealing = 0;

/** An address as the place it shows: without its `show`, which reveal removes as soon as it starts, parameters in order. */
function placeOf(href: string): string {
  const u = new URL(href, 'http://x');
  u.searchParams.delete('show');
  u.searchParams.sort();
  return `${u.pathname}?${u.searchParams.toString()}`;
}

/** Scrolls the card with this stable id into view and puts focus on its heading (waits for the screen to draw it; a card
 * that never shows, a lane with nothing in it, leaves focus on the screen's heading). The heading's focus ring is the one
 * sign of arrival. Bound to the navigation that asked for it (QC78-5): once the address shows another place, or another
 * card is asked for, it stops looking and takes no focus. */
export function reveal(anchor: string): void {
  const t0 = performance.now();
  const mine = ++revealing;
  const at = placeOf(window.location.href);
  const tick = () => {
    if (mine !== revealing || placeOf(window.location.href) !== at) return;
    const main = document.getElementById('main');
    const el = main ? placeElement(main, anchor) : null;
    if (!main || !el) {
      if (performance.now() - t0 < 4000) window.setTimeout(tick, 60);
      else {
        landing = true;
        land();
      }
      return;
    }
    // Its heading; an item that is itself the place (a waiting request: an article that takes focus), the item; a place
    // without a heading (a row of Today's Needs you), its own link.
    const heading = el.matches('h1, h2, h3, article[tabindex]') ? el :(el.querySelector<HTMLElement>('h2, h3') ?? el.querySelector<HTMLElement>('a[href], button') ?? el);
    pin(main, el.matches('h1, h2, h3') ? ((el.closest('.card, section') as HTMLElement | null) ?? el) : el);
    if (!heading.matches('a[href], button') && !heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
    heading.focus({ preventScroll: true });
    showFocus(heading);
  };
  window.setTimeout(tick, 0);
}

// ---- Recently visited (for the palette before anything is typed) ------------------------------------------------------

const RECENT_KEY = 'ts.recent';
const RECENT_DEFAULT = ['s:/', 's:/conversations', 's:/work', 's:/agents', 's:/connections'];

/** Notes a visit to the place an address shows (kept in this browser only; never required). */
export function noteVisit(href: string): void {
  const d = locate(href);
  if (!d) return;
  const prev = readStored(RECENT_KEY, (v): v is string[] => isStringList(v)) ?? [];
  writeStored(RECENT_KEY, [d.id, ...prev.filter((x) => x !== d.id)].slice(0, 8));
}

/** The places visited most recently, then the everyday screens, up to `n`. */
export function recentDestinations(n = 5, here?: string): { items: Destination[]; fromHistory: boolean } {
  const current = here ? locate(here)?.id : undefined;
  const ids = readStored(RECENT_KEY, (v): v is string[] => isStringList(v)) ?? [];
  const byId = new Map(DESTINATIONS.filter(offered).map((d) => [d.id, d]));
  const seen = ids.filter((id) => id !== current).map((id) => byId.get(id)).filter((d): d is Destination => !!d);
  // Topped up with the everyday screens, so the list is useful from the first visit.
  const items = [...seen, ...RECENT_DEFAULT.filter((id) => id !== current).map((id) => byId.get(id)!).filter((d) => !seen.includes(d))].slice(0, n);
  return { items, fromHistory: seen.length > 0 };
}

// ---- Server links ----------------------------------------------------------------------------------------------------

/** TensorBank's addresses for places the Square owns (its Connections and Agents are the Square's Agents; its Setup and
 * guided start, the Square's Setup), so a Bank signpost opens what answers it here. */
const BANK_TO_SQUARE: [RegExp, string][] = [
  [/^\/(?:connections|agents|access)(?:[?/]|$)(?!.*tab=devices)/, '/agents'],
  [/^\/(?:setup|start)(?:[?/]|$)/, '/setup'],
  // Its own account and its triggers: the Square refuses changes to them (bank/proxy.ts), so the Square's places (QC76-4/5).
  [/^\/settings\?(?:.*&)?show=Account(?:&|$)/, '/settings'],
  [/^\/?$/, '/'],
];

/**
 * A signpost's address, as precise as the place that answers it. A TensorBank item (`bank`) opens the Bank's card that
 * answers it, under /bank, unless the Square owns that place; a whole tab where one card is the fix opens that card, as
 * the Bank's own Today does (the integrity check and disk space are shown with the service; not its "Wake a worker"
 * card: the Square refuses its triggers, QC76-4). A Square link keeps its exact place (the server names it: ops/setup.ts).
 */
export function signpostHref(a: { href: string; title: string }, bank = false): string {
  if (!bank) return a.href;
  let href = a.href;
  if (href.startsWith('/operations?tab=restore') && /integrity|disk/i.test(a.title)) href = '/operations?tab=system&show=Service';
  const own = BANK_TO_SQUARE.find(([re]) => re.test(href));
  return own ? own[1] : `/bank${href}`;
}

// ---- The phone's tab bar ---------------------------------------------------------------------------------------------

/** The phone's tab bar (beside Menu), as shipped: the screens used most. */
export const PHONE_TAB_BAR = ['/', '/conversations', '/work', '/agents'];

const TAB_BAR_KEY = 'ts.tabbar';

/** The four screens the owner chose for this phone's tab bar (Customize navigation), else the shipped four. Kept in this
 * browser only: a tab bar suits the device it is on. */
export function savedTabBar(): string[] {
  const raw = readStored(TAB_BAR_KEY, (v): v is string[] => isStringList(v, (to) => SCREENS.some((s) => s.to === to)));
  return raw && raw.length === PHONE_TAB_BAR.length && new Set(raw).size === raw.length ? raw : PHONE_TAB_BAR;
}

/** Keeps this phone's tab bar (null: back to the shipped four). False when this browser couldn't keep it (QC420-4). */
export function saveTabBar(bar: string[] | null): boolean {
  return writeStored(TAB_BAR_KEY, bar && bar.join() !== PHONE_TAB_BAR.join() ? bar : null);
}
