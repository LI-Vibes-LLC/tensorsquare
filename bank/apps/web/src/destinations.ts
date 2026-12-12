// Every place in the admin GUI, in one list: the sidebar's screens (in their sections), the tabs inside them, and the
// cards people go looking for (Workers' "Wake a worker", Import's GitHub). The sidebar, the command palette, the
// Operations tab bar and Today's signposts all read from here, so a place is called the same, described the same and
// found by the same words everywhere.
//
// One word for each thing, everywhere: an "app" is an AI app connected through MCP (ChatGPT, Claude, Codex); a "bot" is
// an agent you set up under Agents, with its own rules. Descriptions name them ("apps and bots") rather than saying
// "agents", which reads as the Agents screen; only the Handoffs panel's own button says "agent". A "connection" is one
// approved app or bot (Connections); a "worker" is a connection doing TensorBank's AI work (Operations › Workers, which
// chooses which connection does each kind); a "trigger" (a webhook, a workspace agent, a Claude Code routine) wakes a
// worker, and each call it makes is a "wake-up"; everything stored is a "record".
//
// The navigation's own words: the "sidebar" (wide screens); on a phone the "tab bar", four screens of the owner's choosing,
// and "Menu", its last tab, which opens every screen the tab bar doesn't show; "Daily", the owner's short list at the top
// of both; and "Customize navigation", which chooses the screens in Daily ("In Daily") and orders each section (and
// chooses the tab bar's four), called that everywhere. A "section" (Daily, Keep track…) is a heading in the sidebar and the Menu, never a place. A path
// names the screen, then the group its tab is listed under where the screen groups its tabs (Operations' five), then the
// tab, then the card ("Operations › Automation › Workers"), only in that order, and the same in the palette, the top bar,
// the Operations heading and Today's signposts (where).
import type { IconName } from './components/Icon';
import { navigate } from './router';
import { googleOffered, inSquarePlace, SQUARE, squareTabBar } from './square/square'; // TensorSquare fork (docs/fork-ledger.md)

export type SectionId = 'daily' | 'track' | 'bring' | 'ai' | 'admin';

/** The sidebar's sections, in order, each under its heading. Daily is the short list used most (the phone's tab bar
 * shows most of the same screens, so its menu lists the rest of Daily under the same heading, saying where the others
 * are). In the sidebar Daily always shows; the other sections are headings that fold their screens away. */
export const SECTIONS: { id: SectionId; label: string; about: string }[] = [
  { id: 'daily', label: 'Daily', about: 'The screens used most' },
  { id: 'track', label: 'Keep track', about: 'Promises, people and projects' },
  { id: 'bring', label: 'Bring in', about: 'Where your records come from' },
  { id: 'ai', label: 'AI and access', about: 'The AI apps and bots you allow' },
  { id: 'admin', label: 'Admin', about: 'Setup, overview, settings' },
];

/** Today is always in Daily (it is home), first as shipped. The owner can move any other Daily screen out (Customize navigation): it then
 * folds under the section it fits best, after that section's own screens. */
export const DAILY_FOLDS: Record<string, SectionId> = {
  '/ask': 'track',
  '/library': 'track',
  '/review': 'track',
  '/operations': 'admin',
};

/** A sidebar screen. `to` is also its key in the owner's saved sidebar arrangement (/ui/sidebar). */
export interface Screen {
  to: string;
  label: string;
  /** A few words, shown under the name where the screen is chosen from a list (an opened sidebar section, the phone
   * menu, the palette), and first in the tooltip of its name in a folded section's list. */
  hint: string;
  icon: IconName;
  section: SectionId;
  /** What you find and do there, beyond its few words (never repeating them): its tooltip in the sidebar and the phone
   * menu, what screen readers hear after its name, and its line in the palette. */
  description: string;
  synonyms: string[];
  match: (path: string) => boolean;
}

const at = (prefix: string) => (p: string) => p === prefix || p.startsWith(`${prefix}/`) || p.startsWith(`${prefix}?`);

export const SCREENS: Screen[] = [
  {
    to: '/',
    label: 'Today',
    hint: 'What’s new, what’s due',
    icon: 'sun',
    section: 'daily',
    description: 'Your morning briefing, what changed since you last looked, and what needs you.',
    synonyms: ['home', 'dashboard', 'start page', 'whats new', 'read briefing', 'needs you'],
    match: (p) => p === '/',
  },
  {
    to: '/ask',
    label: 'Ask',
    hint: 'Answers, with sources',
    icon: 'ask',
    section: 'daily',
    description: 'Ask in plain words; the answer comes from your records, each point with its source.',
    synonyms: ['question', 'answer', 'chat', 'query'],
    match: at('/ask'),
  },
  {
    to: '/library',
    label: 'Library',
    hint: 'Every record',
    icon: 'library',
    section: 'daily',
    description: 'Search, filter, read and edit every record, or write a new note.',
    synonyms: ['records', 'notes', 'documents', 'files', 'browse', 'search records'],
    match: at('/library'),
  },
  {
    to: '/review',
    label: 'Review',
    hint: 'Confirm new records',
    icon: 'check',
    section: 'daily',
    description: 'Confirm or correct new records, merge duplicates, and accept or turn down suggestions.',
    synonyms: ['unreviewed', 'confirm', 'approve', 'triage', 'inbox'],
    match: at('/review'),
  },
  {
    to: '/operations',
    label: 'Operations',
    hint: 'AI, jobs, quality, health, backups',
    icon: 'operations',
    section: 'daily',
    description: 'Everything behind the scenes, in five groups: AI work, Automation, Quality, Health and Data care.',
    synonyms: ['ops', 'admin', 'behind the scenes'],
    match: (p) => at('/operations')(p) || p.startsWith('/evals'),
  },
  {
    to: '/commitments',
    label: 'Commitments',
    hint: 'Promises, decisions',
    icon: 'clock',
    section: 'track',
    description: 'Promises and decisions found in your records: what is open, done or dropped, and why each was decided.',
    synonyms: ['promises', 'todos', 'tasks', 'due', 'deadlines'],
    match: at('/commitments'),
  },
  {
    to: '/people',
    label: 'People',
    hint: 'Contacts, open items',
    icon: 'user',
    section: 'track',
    description: 'The people and organizations in your records, and what is open with each.',
    synonyms: ['contacts', 'person', 'organizations', 'who'],
    match: at('/people'),
  },
  {
    to: '/projects',
    label: 'Projects',
    hint: 'Records by project',
    icon: 'projects',
    section: 'track',
    description: 'Each project’s records and current-state brief; rename or merge projects.',
    synonyms: ['project brief', 'folders', 'rename project', 'merge project'],
    match: at('/projects'),
  },
  {
    to: '/watching',
    label: 'Watching',
    hint: 'Questions you follow',
    icon: 'eye',
    section: 'track',
    description: 'Follow a question: when new records match it, you get a short answer.',
    synonyms: ['watch', 'watches', 'alerts', 'monitor', 'follow', 'keep an eye on'],
    match: at('/watching'),
  },
  {
    to: '/docpress',
    label: 'Doc Press',
    hint: 'Docs tracking a repo',
    icon: 'layers',
    section: 'track',
    description: 'Start a press: a document kept up to date with a GitHub repository, release by release. Needs GitHub connected (under Import).',
    synonyms: ['document', 'docs', 'release notes', 'changelog', 'readme', 'repository', 'keep a document up to date', 'maintained document', 'repository changes', 'press'],
    match: at('/docpress'),
  },
  {
    to: '/graph',
    label: 'Graph',
    hint: 'How records link',
    icon: 'graph',
    section: 'track',
    description: 'Explore a map of your records and the links between them.',
    synonyms: ['map', 'network', 'links', 'relations', 'visualize'],
    match: at('/graph'),
  },
  {
    to: '/import',
    label: 'Import',
    hint: 'GitHub, Google, files',
    icon: 'upload',
    section: 'bring',
    description: 'Connect GitHub and Google; upload files, chat exports and TensorBank packages; set up quick capture.',
    synonyms: ['upload', 'add files', 'bring in', 'connect gmail', 'connect drive', 'connect google', 'accounts'],
    match: at('/import'),
  },
  {
    to: '/sources',
    label: 'Sources',
    hint: 'What to collect, when',
    icon: 'database',
    section: 'bring',
    description: 'For each source: what it collects, how often, and into which project.',
    synonyms: ['collectors', 'source rules', 'collection', 'sync', 'drive folders'],
    match: at('/sources'),
  },
  {
    to: '/connections',
    label: 'Connections',
    hint: 'AI apps via MCP',
    icon: 'connections',
    section: 'ai',
    description: 'Connect AI apps (ChatGPT, Claude, Codex) and bots through MCP, and the computers that send their sessions. GitHub and Google are under Import.',
    synonyms: ['mcp', 'apps', 'integrations', 'oauth', 'connect chatgpt', 'connect claude', 'codex'],
    match: at('/connections'),
  },
  {
    to: '/agents',
    label: 'Agents',
    hint: 'Bots and their rules',
    icon: 'bot',
    section: 'ai',
    description: 'Set up a bot and its rules: what it may read, its index and its inbox.',
    synonyms: ['bots', 'dots', 'new bot', 'add a bot', 'bot policy', 'grok', 'hermes'],
    match: at('/agents'),
  },
  {
    to: '/voice',
    label: 'Voice',
    hint: 'How your bots write',
    icon: 'voice',
    section: 'ai',
    description: 'Writing voices learned from what bots drafted and what was actually posted.',
    synonyms: ['voice profile', 'writing style', 'tone', 'voice guide'],
    match: at('/voice'),
  },
  {
    to: '/access',
    label: 'Access',
    hint: 'Who read what',
    icon: 'shield',
    section: 'ai',
    description: 'What each app and bot searched for and read, with anything unusual flagged.',
    synonyms: ['who read', 'privacy', 'reads', 'security', 'access log'],
    match: at('/access'),
  },
  {
    // The index of the places where things are set up (screens/Setup.tsx): it links to them, and never replaces them.
    // Its words don't include any one place's own ("webhook", "github"), so a search for those still opens that place.
    // The guided first result (/start) is listed under it, so it is lit there too.
    to: '/setup',
    label: 'Setup',
    hint: 'Apps, sources, workers: what’s left',
    icon: 'list-checks',
    section: 'admin',
    description: 'Where to connect AI apps, sources and workers, with what’s done and what’s left, in four groups; and which of Connections, Agents and Workers you need.',
    synonyms: ['setup', 'set up', 'getting started', 'configure', 'configuration', 'integrations', 'connect an ai app', 'what is left', 'which one do i need', 'onboarding'],
    match: (p) => at('/setup')(p) || at('/start')(p),
  },
  {
    to: '/overview',
    label: 'Overview',
    hint: 'Bank at a glance',
    icon: 'overview',
    section: 'admin',
    description: 'Counts, sources and recent activity for the whole bank.',
    synonyms: ['stats', 'status', 'numbers', 'totals'],
    match: at('/overview'),
  },
  {
    to: '/settings',
    label: 'Settings',
    hint: 'Account, time zone, AI costs, pausing',
    icon: 'sliders',
    section: 'admin',
    description: 'Your password and sessions, time zone and quiet hours, AI providers and what they cost, pausing, and deletions.',
    synonyms: ['preferences', 'account', 'config', 'options'],
    match: at('/settings'),
  },
];

// ---- Operations: its tabs, in labelled groups ------------------------------------------------------------------------

export type OpsTab = 'queue' | 'submissions' | 'handoffs' | 'playbooks' | 'workers' | 'schedules' | 'jobs' | 'yield' | 'lab' | 'activity' | 'graph' | 'system' | 'retention' | 'restore';

export interface OpsTabInfo {
  id: OpsTab;
  label: string;
  icon: IconName;
  /** A few words, shown where people choose a tab. */
  short: string;
  /** What the tab is for beyond its few words, shown above its panel (never repeating them). */
  detail: string;
  description: string;
  synonyms: string[];
  /** The tab's main cards: "Jump to" links named as the card or inner tab they open ([label, heading], plus the query
   * that shows the card when it sits under an inner tab, as Model Lab's trials do). */
  sections?: [label: string, heading: string, query?: Record<string, string | null>][];
  /** Cards on another tab that belong with this one ([label, tab, heading]): "Elsewhere" links beside the jump links. */
  elsewhere?: [string, OpsTab, string][];
  related?: OpsTab[];
}

export interface OpsGroup {
  id: string;
  label: string;
  icon: IconName;
  tabs: OpsTabInfo[];
}

// Within each group the tab people need most comes first: the sidebar's group links open it.
export const OPS_GROUPS: OpsGroup[] = [
  {
    id: 'ai',
    label: 'AI work',
    icon: 'queue',
    tabs: [
      {
        id: 'queue',
        label: 'Work queue',
        icon: 'queue',
        short: 'Waiting, in progress and done',
        detail: 'Each item with its task and status, newest first; work a worker set aside is listed above them, with why.',
        description: 'AI work: waiting, in progress and recently done.',
        synonyms: ['pending work', 'queue', 'waiting work', 'backlog', 'ai work', 'held work', 'overdue work'],
        related: ['workers', 'submissions'],
      },
      {
        id: 'handoffs',
        label: 'Handoffs',
        icon: 'corner-left',
        short: 'Work passed between apps and bots',
        detail: 'Follow what one app or bot handed to another, or hand work to one yourself.',
        description: 'Work one app or bot handed to another; hand work to one yourself.',
        synonyms: ['handed', 'hand off', 'hand work to', 'delegate', 'pass work'],
        related: ['workers'],
      },
      {
        id: 'submissions',
        label: 'Submissions',
        icon: 'send',
        short: 'Results workers sent back',
        detail: 'Each result ChatGPT and other workers sent, and why any were rejected.',
        description: 'Results workers sent back, and why any were rejected.',
        synonyms: ['results', 'rejected', 'refused', 'submitted'],
        related: ['queue', 'yield'],
      },
      {
        id: 'playbooks',
        label: 'Playbooks',
        icon: 'scroll',
        short: 'Instructions workers follow',
        detail: 'What each kind of AI work is told to do; try a new version with an evaluation first.',
        description: 'What workers are told to do for each kind of AI work.',
        synonyms: ['prompts', 'instructions', 'evals', 'evaluations'],
        related: ['lab'],
      },
    ],
  },
  {
    id: 'automation',
    label: 'Automation',
    icon: 'zap',
    tabs: [
      {
        id: 'workers',
        label: 'Workers',
        icon: 'cpu',
        short: 'Who does what; what wakes them',
        detail: 'Add the triggers (webhooks and more) that wake workers, and choose which connection does each kind of work, in what order.',
        description: 'Triggers (webhooks and more) that wake workers, and which connection does each kind of work.',
        synonyms: ['routing', 'who does the work', 'worker order', 'assign work'],
        sections: [
          ['Wake a worker', 'Wake a worker'],
          ['Who does the work', 'Who does the work'],
          ['OpenRouter', 'OpenRouter'],
          ['Connected workers', 'Connected workers'],
        ],
        // Triggers are set up here; what they sent is listed on Schedules.
        elsewhere: [['Wake-up history', 'schedules', 'Wake-up history']],
        related: ['schedules', 'queue'],
      },
      {
        id: 'schedules',
        label: 'Schedules',
        icon: 'calendar',
        short: 'When things run',
        detail: 'The morning briefing, weekly review, scheduled wake-ups and jobs: when each runs next, and how it went. Wake-up history lists every wake-up your triggers sent.',
        description: 'When the morning briefing, weekly review, wake-ups and jobs run.',
        synonyms: ['briefing time', 'morning briefing', 'weekly review', 'cron', 'timer', 'when it runs', 'run times'],
        sections: [
          ['Schedules', 'Schedules'],
          ['Wake-up history', 'Wake-up history'],
          ['Event subscriptions', 'Event subscriptions'],
        ],
        // What sent those wake-ups: the triggers, set up on Workers.
        elsewhere: [['Wake a worker', 'workers', 'Wake a worker']],
        related: ['workers', 'jobs'],
      },
      {
        id: 'jobs',
        label: 'Jobs',
        icon: 'refresh',
        short: 'Repeatable asks and briefs',
        detail: 'How many runs you have allowed each, and how each run went.',
        description: 'Repeatable asks and briefs, and the runs you allow them.',
        synonyms: ['repeatable', 'recurring', 'grant runs', 'standing grant'],
        related: ['schedules'],
      },
    ],
  },
  {
    id: 'quality',
    label: 'Quality',
    icon: 'flask',
    tabs: [
      {
        id: 'lab',
        label: 'Model Lab',
        icon: 'flask',
        short: 'Compare models on real work',
        detail: 'Run recent work through other models or effort levels, side by side.',
        description: 'Compare models and effort levels on recent work.',
        synonyms: ['compare models', 'trial', 'trials', 'benchmark', 'which model', 'model comparison'],
        // Model Lab's own tabs: Results (the default) and Trials, which holds New trial.
        sections: [
          ['Results', 'Results by task, model and effort', { lab: null, trial: null }],
          ['New trial', 'New trial', { lab: 'trials', trial: null }],
          ['Trials', 'Trials', { lab: 'trials', trial: null }],
        ],
        related: ['yield', 'playbooks'],
      },
      {
        id: 'yield',
        label: 'Yield',
        icon: 'chart',
        short: 'How useful each task is',
        detail: 'Done, empty, and judged right or wrong in your spot checks, by task and connection.',
        description: 'How often each kind of AI work is done, empty, right or wrong.',
        synonyms: ['quality', 'accuracy', 'spot check results', 'success rate', 'reliability'],
        sections: [
          ['By task', 'By task'],
          ['By connection', 'By connection'],
          ['Screens', 'Screens'],
        ],
        related: ['lab'],
      },
    ],
  },
  {
    id: 'health',
    label: 'Health',
    icon: 'operations',
    tabs: [
      {
        id: 'activity',
        label: 'Activity',
        icon: 'history',
        short: 'The audit trail',
        detail: 'Every call, read, save and change, newest first.',
        description: 'Every call, read, save and change, newest first.',
        synonyms: ['audit log', 'audit trail', 'log', 'events', 'what happened'],
        related: ['system'],
      },
      {
        id: 'system',
        label: 'System',
        icon: 'server',
        short: 'Service, checks and search',
        detail: 'Versions, uptime, the daily integrity check and disk space; the search engine and how well search finds things.',
        description: 'Service status, the daily integrity check, disk space and search quality.',
        synonyms: ['version', 'service status', 'integrity check', 'disk space', 'health check', 'search index', 'search quality', 'export package'],
        sections: [
          ['Service', 'Service'],
          ['Search', 'Search'],
        ],
        related: ['restore'],
      },
      {
        id: 'graph',
        label: 'Graph health',
        icon: 'unlink',
        short: 'Broken links, with fixes',
        detail: 'Orphans, broken links and other problems in the graph, each with a fix.',
        description: 'Broken links and other graph problems, each with a fix.',
        synonyms: ['broken links', 'orphans', 'graph problems'],
      },
    ],
  },
  {
    id: 'data',
    label: 'Data care',
    icon: 'archive',
    tabs: [
      {
        id: 'restore',
        label: 'Backups and restore',
        icon: 'archive',
        short: 'Backup history; restore one',
        detail: 'Every nightly backup and whether it worked, then putting one back in place when you need to.',
        description: 'Every backup and whether it worked; restore the bank from one.',
        synonyms: ['backup', 'backups', 'nightly backup', 'backup status', 'backup history', 'restore drill'],
        sections: [
          ['Backups', 'Backups'],
          ['Restore from a backup', 'Restore from a backup'],
        ],
        related: ['system'],
      },
      {
        id: 'retention',
        label: 'Retention',
        icon: 'filter',
        short: 'Archive old records',
        detail: 'Each rule, what it did, and undo for any of it.',
        description: 'Rules that archive or retire old records, with undo.',
        synonyms: ['archive old records', 'cleanup', 'expire', 'retire records'],
        related: ['restore'],
      },
    ],
  },
];

export const OPS_TABS: OpsTabInfo[] = OPS_GROUPS.flatMap((g) => g.tabs);

/** The group an Operations tab is listed under. */
export function opsGroupOf(tab: OpsTab): OpsGroup {
  return OPS_GROUPS.find((g) => g.tabs.some((t) => t.id === tab))!;
}

// ---- Destinations: everything the palette can jump to ----------------------------------------------------------------

export interface Destination {
  id: string;
  label: string;
  /** Where it lives, outermost first: the screen for a tab, the screen and tab for a card; empty for a screen. (Search
   * matches these names; the group a tab is listed under is shown, not searched: `group`.) */
  path: string[];
  /** The group its tab is listed under, for a tab or card in Operations ("Automation"): shown after the screen in its
   * path (trail, where). */
  group?: string;
  /** Where it opens; a card's link carries ?show=<its heading>, which the shell scrolls to (App.tsx). */
  to: string;
  /** A card's heading. */
  anchor?: string;
  icon: IconName;
  /** A card's job, in a word or two, shown before its name in the palette ("Set up", "Check"), so cards that live side
   * by side (Wake a worker, Wake-up history) are told apart at a glance. Screens and tabs are opened ("Open"). */
  verb?: string;
  description: string;
  synonyms: string[];
  kind: 'screen' | 'tab' | 'card';
  section: SectionId;
}

const screen = (to: string): Screen => SCREENS.find((s) => s.to === to)!;

function sub(parentTo: string, d: Omit<Destination, 'section' | 'path' | 'kind'> & { under?: string; kind?: Destination['kind'] }): Destination {
  const p = screen(parentTo);
  const { under, ...rest } = d;
  // A card opens its screen (or tab) and asks the shell to show its heading.
  const to = rest.anchor ? `${rest.to}${rest.to.includes('?') ? '&' : '?'}show=${encodeURIComponent(rest.anchor)}` : rest.to;
  // In Operations, the group its tab is listed under.
  const opsTab = parentTo === '/operations' ? (new URL(rest.to, 'http://x').searchParams.get('tab') as OpsTab | null) : null;
  const group = opsTab ? opsGroupOf(opsTab).label : undefined;
  return { kind: 'tab', ...rest, to, path: under ? [p.label, under] : [p.label], group, section: p.section };
}

export const DESTINATIONS: Destination[] = [
  ...SCREENS.map((s): Destination => ({ id: `s:${s.to}`, label: s.label, path: [], to: s.to, icon: s.icon, description: s.description, synonyms: s.synonyms, kind: 'screen', section: s.section })),
  ...OPS_TABS.map((t) => sub('/operations', { id: `ops:${t.id}`, label: t.label, to: `/operations?tab=${t.id}`, icon: t.icon, description: t.description, synonyms: t.synonyms })),
  // Cards inside Operations tabs.
  sub('/operations', {
    id: 'ops:workers:wake',
    kind: 'card',
    under: 'Workers',
    label: 'Wake a worker',
    to: '/operations?tab=workers',
    anchor: 'Wake a worker',
    icon: 'zap',
    verb: 'Set up',
    description: 'Add a trigger, such as a webhook, that wakes a worker when work waits.',
    synonyms: ['webhook', 'webhooks', 'trigger', 'triggers', 'add a trigger', 'wake', 'call a webhook', 'notify a worker'],
  }),
  sub('/operations', {
    id: 'ops:workers:openrouter',
    kind: 'card',
    under: 'Workers',
    label: 'OpenRouter',
    to: '/operations?tab=workers',
    anchor: 'OpenRouter',
    icon: 'route',
    verb: 'Set up',
    description: 'AI work through OpenRouter, with a model per task and a cap.',
    synonyms: ['api key', 'monthly cap', 'spending cap', 'model per task'],
  }),
  sub('/operations', {
    id: 'ops:schedules:deliveries',
    kind: 'card',
    under: 'Schedules',
    label: 'Wake-up history',
    to: '/operations?tab=schedules',
    anchor: 'Wake-up history',
    icon: 'bell',
    verb: 'Check',
    description: 'Every wake-up your triggers sent, and whether it arrived.',
    synonyms: ['wake deliveries', 'webhook log', 'webhook history', 'did my webhook fire', 'trigger history', 'delivery log', 'wake log', 'wake-ups'],
  }),
  sub('/operations', {
    id: 'ops:restore:restore',
    kind: 'card',
    under: 'Backups and restore',
    label: 'Restore from a backup',
    to: '/operations?tab=restore',
    anchor: 'Restore from a backup',
    icon: 'history',
    verb: 'Start',
    description: 'Put the bank back as it was at a backup: choose one, check it, then restore.',
    synonyms: ['restore', 'restore a backup', 'recover', 'roll back'],
  }),
  sub('/operations', {
    id: 'ops:lab:trial',
    kind: 'card',
    under: 'Model Lab',
    label: 'New trial',
    to: '/operations?tab=lab&lab=trials',
    anchor: 'New trial',
    icon: 'play',
    verb: 'Start',
    description: 'Run recent work through other models and compare the results.',
    synonyms: ['start a trial', 'run a trial', 'try another model'],
  }),
  sub('/operations', {
    id: 'ops:lab:trials',
    kind: 'card',
    under: 'Model Lab',
    label: 'Trials',
    to: '/operations?tab=lab&lab=trials',
    anchor: 'Trials',
    icon: 'list',
    verb: 'Check',
    description: 'The trials you ran, each with how the other model did.',
    synonyms: ['past trials', 'trial results'],
  }),
  // The guided first result, listed under Setup (its own address, /start).
  sub('/setup', {
    id: 'setup:start',
    kind: 'card',
    label: 'Get started',
    to: '/start',
    icon: 'play',
    verb: 'Start',
    description: 'A guided first result: connect an app, add sources, ask, and accept the answer.',
    synonyms: ['guide', 'first result', 'tutorial', 'walkthrough', 'first steps'],
  }),
  // Tabs of other screens.
  sub('/commitments', { id: 'commit:done', label: 'Done and dropped', to: '/commitments?tab=done', icon: 'circle-check', description: 'Commitments kept or let go.', synonyms: ['done', 'dropped', 'closed', 'completed', 'finished'] }),
  sub('/commitments', { id: 'commit:decisions', label: 'Decisions', to: '/commitments?tab=decisions', icon: 'scale', description: 'What was decided and why, each with the words it came from.', synonyms: ['decision log', 'decided', 'why we decided'] }),
  sub('/ask', { id: 'ask:pack', label: 'Context pack', to: '/ask?mode=pack', icon: 'clipboard', description: 'Preview what an app or bot gets when it asks for context.', synonyms: ['context', 'preview context', 'what bots see'] }),
  sub('/connections', { id: 'conn:apps', label: 'Apps and bots', to: '/connections', icon: 'key', description: 'AI apps and bots connected through MCP, one connection each.', synonyms: ['connect chatgpt', 'connect claude', 'mcp apps'] }),
  sub('/connections', { id: 'conn:devices', label: 'Devices', to: '/connections?tab=devices', icon: 'laptop', description: 'Computers sending Claude Code and Codex sessions.', synonyms: ['computers', 'pc', 'laptop', 'collector', 'tailscale', 'machines'] }),
  ...(
    [
      ['bots', 'Bot saves', 'inbox', 'What your bots saved, waiting for you to confirm.', ['bot inbox', 'bot saves']],
      ['ai', 'AI-written', 'sparkles', 'Summaries, briefs and answers written by ChatGPT or other apps.', ['ai written', 'summaries to review']],
      ['sources', 'Sources', 'download', 'Collected and imported records not yet confirmed.', ['unconfirmed', 'unconfirmed sources']],
      ['conflicts', 'Contradictions', 'alert', 'Records found contradicting each other.', ['conflicts', 'contradicting']],
      ['duplicates', 'Duplicates', 'copy', 'Records that say the same thing: merge them or keep both.', ['merge duplicates', 'dedupe', 'same records']],
      ['suggestions', 'Suggestions', 'bulb', 'Tags, projects and links that apps and bots suggested.', ['suggested tags', 'proposals']],
      ['lessons', 'Lessons', 'book-open', 'What your corrections teach; adopt one to keep it as a memory record.', ['corrections', 'learn']],
      ['upkeep', 'Maintenance', 'wrench', 'Broken links, out-of-date summaries, unanswered questions and more.', ['upkeep', 'stale summaries']],
    ] as const
  ).map(([lane, label, icon, description, synonyms]) => sub('/review', { id: `review:${lane}`, label, to: `/review?lane=${lane}`, icon, description, synonyms: [...synonyms] })),
  // Cards on Import.
  ...(
    [
      ['files', 'Files and folders', 'Files and folders', 'file', 'Upload', 'Upload documents: Markdown, Word, PDF, CSV and more.', ['upload files', 'pdf', 'word', 'drag and drop', 'folder']],
      ['export', 'ChatGPT or Claude.ai export', 'ChatGPT or Claude.ai data export', 'message', 'Import', 'Bring in your ChatGPT or Claude.ai history.', ['chatgpt history', 'claude history', 'conversations', 'data export']],
      ['google', 'Google: Gmail, Drive and Calendar', 'Google: Gmail, Drive and Calendar', 'mail', 'Connect', 'Collect Gmail, Drive files and Calendar events.', ['gmail', 'drive', 'google drive', 'calendar', 'connect google', 'email']],
      ['github', 'GitHub', 'GitHub', 'git-branch', 'Connect', 'Collect issues and pull requests from repositories you choose.', ['connect github', 'repo', 'repositories', 'git', 'issues', 'pull requests']],
      ['capture', 'Quick capture', 'Quick capture', 'bookmark', 'Set up', 'Save a web page or selection with the bookmarklet.', ['clipper', 'bookmarklet', 'save a page', 'web page']],
      ['package', 'TensorBank package', 'A TensorBank package', 'package', 'Import', 'Bring in a bank exported from another TensorBank.', ['package', 'import package', 'migrate']],
    ] as const
  ).map(([id, label, anchor, icon, verb, description, synonyms]) =>
    sub('/import', { id: `import:${id}`, kind: 'card', label, to: '/import', anchor, icon, verb, description, synonyms: [...synonyms] }),
  ),
  // Cards in Settings.
  ...(
    [
      ['account', 'Account', 'Account', 'lock', 'Change', 'Your password, recovery codes and signed-in sessions.', ['password', 'change password', 'recovery codes', 'sessions', 'sign out everywhere']],
      ['pause', 'Pause', 'Pause', 'pause', 'Change', 'Pause automatic collection or AI work, and resume it.', ['pause collection', 'pause ai', 'resume', 'stop']],
      ['freshness', 'Freshness', 'Freshness', 'hourglass', 'Change', 'How search treats older records.', ['older records', 'stale', 'decay', 'ranking']],
      ['time', 'Time and quiet hours', 'Time and quiet hours', 'moon', 'Change', 'The time zone for schedules, and quiet hours for wake-ups.', ['time zone', 'timezone', 'quiet hours', 'do not disturb']],
      ['briefs', 'Project briefs', 'Project briefs', 'file-check', 'Change', 'Whether bots read only the briefs you accepted.', ['brief settings', 'accepted briefs']],
      ['providers', 'Providers and usage', 'Providers and usage', 'card', 'Check', 'The AI providers in use, and what they cost this month.', ['usage', 'costs', 'spend', 'billing', 'embeddings']],
      ['backups', 'Backups', 'Backups', 'drive', 'Check', 'A summary; the full view is Operations › Data care › Backups and restore.', ['backup summary']],
      ['deletions', 'Deletions', 'Deletions', 'trash', 'Check', 'Records you deleted, and stopping a source from sending one again.', ['deleted records', 'undelete', 'blocked']],
    ] as const
  ).map(([id, label, anchor, icon, verb, description, synonyms]) =>
    sub('/settings', { id: `settings:${id}`, kind: 'card', label, to: '/settings', anchor, icon, verb, description, synonyms: [...synonyms] }),
  ),
].filter((d) => inSquarePlace(d.to)); // TensorSquare fork (docs/fork-ledger.md)

/** Google off in this Square (N2): its card isn't offered (search, fuzzy suggestions, recent places). */ // TensorSquare fork (docs/fork-ledger.md)
const offeredHere = (d: Pick<Destination, 'id'>): boolean => d.id !== 'import:google' || googleOffered();

/** Google off in this Square (N2): Import names only what remains. */ // TensorSquare fork (docs/fork-ledger.md)
export function withoutGoogle(): void {
  const description = 'Connect GitHub; upload files, chat exports and TensorBank packages; set up quick capture.';
  const s = SCREENS.find((x) => x.to === '/import');
  if (s) Object.assign(s, { hint: 'GitHub, files', description });
  const d = DESTINATIONS.find((x) => x.id === 's:/import');
  if (d) d.description = description;
}

/** The places on the way to a destination, outermost first, its group after the screen: ["Operations", "Automation",
 * "Workers"] for the Wake a worker card, ["Operations", "Automation"] for the Workers tab, [] for a screen. */
export function trail(d: Pick<Destination, 'path' | 'group'>): string[] {
  return d.group ? [d.path[0]!, d.group, ...d.path.slice(1)] : d.path;
}

/** Where a destination is, by one rule everywhere: screen › group › tab › card ("Operations › Automation › Workers ›
 * Wake a worker"). */
export function where(d: Destination): string {
  return [...trail(d), d.label].join(' › ');
}

/** Library views a link can open, by the filter it sets ([key, its value or any, name]). */
const LIBRARY_VIEWS: [key: string, value: string | null, label: string][] = [
  ['held', null, 'Held source updates'],
  ['fixtures', 'only', 'Test fixtures'],
  ['stale', null, 'Stale results'],
];

/** Where an in-app link goes, as precisely as it says: the card it shows too ("Operations › Backups and restore › Backups"),
 * or the Library view it opens ("Library › Test fixtures"). */
export function whereTo(href: string): string | null {
  return whereSteps(href)?.join(' › ') ?? null;
}

/** The same path as steps, outermost first (["Operations", "Data care", "Backups and restore", "Backups"]): Today's
 * signposts name the last as what they open, and the rest, more quietly, as where it is. */
export function whereSteps(href: string): string[] | null {
  const d = locate(href);
  if (!d) return null;
  const steps = [...trail(d), d.label];
  const params = new URL(href, 'http://x').searchParams;
  const show = params.get('show');
  if (show && show !== d.anchor) return [...steps, show];
  const view = d.id === 's:/library' ? LIBRARY_VIEWS.find(([k, v]) => params.has(k) && (v === null || params.get(k) === v)) : undefined;
  return view ? [...steps, view[2]] : steps;
}

/** A signpost's end, named by the place it opens as the heading there names it: the screen, or the tab (an Operations
 * tab, a Review lane), with the places on the way as `at`, outermost first. A card or view inside it is not a place of
 * its own: it is `part`, said in the signpost's name and tooltip only. { place: "System", part: "Service", at:
 * ["Operations", "Health"] }; { place: "AI-written", part: null, at: ["Review"] }; { place: "Library", part: "Held source
 * updates", at: [] }. A part the place's name already starts with is left out ("Backups and restore", not "Backups"). */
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

/** How well a destination matches what was typed (0: not at all). Names first, then the words people use, then descriptions. */
export function score(d: Destination, query: string): number {
  const q = norm(query);
  if (!q) return 0;
  const label = norm(d.label);
  const full = norm([...d.path, d.label].join(' '));
  const syns = d.synonyms.map(norm);
  let s: number;
  if (label === q) s = 100;
  else if (syns.includes(q)) s = 92;
  else if (label.startsWith(q)) s = 85;
  else if (full.startsWith(q) || (wordStart(full, q) && full.endsWith(q))) s = 80;
  else if (syns.some((x) => x.startsWith(q))) s = 75;
  else if (wordStart(label, q)) s = 70;
  else if (syns.some((x) => wordStart(x, q))) s = 62;
  else {
    const tokens = q.split(' ');
    const names = [full, ...syns].join(' | ');
    const desc = norm(d.description);
    if (tokens.every((t) => wordStart(names, t))) s = 50;
    else if (tokens.every((t) => t.length > 1 && wordStart(`${names} ${desc}`, t))) s = 35;
    else return 0;
  }
  return s + (d.kind === 'screen' ? 2 : d.kind === 'tab' ? 1 : 0);
}

/**
 * The places that match, best first. A screen or tab is left out when a card on it already matched better: the card
 * opens the same place, at what was asked for ("webhook" offers Set up: Wake a worker, in Operations › Automation ›
 * Workers, and not also Open: Workers), so two results never lead to one place under different verbs.
 */
export function searchDestinations(query: string, limit = 8): Destination[] {
  const ranked = DESTINATIONS.map((d, i) => ({ d, i, s: score(d, query) }))
    .filter((x) => x.s > 0 && offeredHere(x.d)) // TensorSquare fork (docs/fork-ledger.md)
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.d);
  const on = (card: Destination, d: Destination) => card.kind === 'card' && card.path.join('\n') === [...d.path, d.label].join('\n');
  return ranked.filter((d, k) => d.kind === 'card' || !ranked.slice(0, k).some((c) => on(c, d))).slice(0, limit);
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

/** Places whose names or words are a typo away from what was typed ("webhok", "shedules"): offered when nothing matches. */
export function closeDestinations(query: string, limit = 4): Destination[] {
  const tokens = norm(query).split(' ').filter((t) => t.length >= 4);
  if (!tokens.length) return [];
  return DESTINATIONS.map((d, i) => {
    const words = norm([d.label, ...d.synonyms].join(' ')).split(' ');
    const hit = tokens.filter((t) => words.some((w) => w.length >= 3 && edits(t, w, t.length >= 7 ? 2 : 1) <= (t.length >= 7 ? 2 : 1))).length;
    return { d, i, s: hit / tokens.length + (d.kind === 'screen' ? 0.02 : d.kind === 'tab' ? 0.01 : 0) };
  })
    .filter((x) => x.s >= 0.5 && offeredHere(x.d)) // TensorSquare fork (docs/fork-ledger.md)
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .slice(0, limit)
    .map((x) => x.d);
}

/** The destination an in-app link leads to (exact, else the same screen with the most matching query keys). */
export function locate(href: string): Destination | null {
  const u = new URL(href, 'http://x');
  let best: { d: Destination; n: number } | null = null;
  for (const d of DESTINATIONS) {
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
  // Operations always shows a tab (the first, Work queue, when the address names none it has), so it is named by that tab
  // everywhere, the same with or without ?tab= ("Operations › AI work › Work queue").
  if (best?.d.id === 's:/operations' && !inSquarePlace(href)) return best.d; // TensorSquare fork (docs/fork-ledger.md)
  if (best?.d.id === 's:/operations') return DESTINATIONS.find((d) => d.id === `ops:${OPS_TABS[0]!.id}`) ?? best.d;
  if (best) return best.d;
  const s = SCREENS.find((x) => x.match(u.pathname));
  return s ? DESTINATIONS.find((d) => d.id === `s:${s.to}`) ?? null : null;
}

// ---- Going there -----------------------------------------------------------------------------------------------------

// Keyboard focus follows a chosen destination by one rule: it lands on the heading that names it. A card's heading
// (reveal, below); otherwise the screen's main heading, which on Operations also names the open tab; the main area on a
// screen without one. What has focus is always in full view: a screen opens at its top, and a card sits just under the
// bar that names the place (App.tsx: the top bar on wide screens, PlaceBar on a phone), clear of the phone's tab bar.
let landing = false;

/** Room above a revealed card: the phone's place bar (36px) and some air, the same on wide screens. */
export const REVEAL_TOP = 52;

/** Opens a destination; a card is scrolled into view, its heading focused, once its screen has drawn it. */
export function goTo(d: Pick<Destination, 'to'>): void {
  const here = window.location.pathname + window.location.search === d.to;
  landing = !d.to.includes('show=');
  navigate(d.to);
  if (here) land();
}

/** Puts focus on the main heading of a screen just opened by goTo (the shell calls it on every change of address). */
export function land(): void {
  if (!landing) return;
  landing = false;
  const t0 = performance.now();
  const tick = () => {
    const main = document.getElementById('main');
    const h = main?.querySelector<HTMLElement>('h1') ?? null;
    if (!h && performance.now() - t0 < 600) {
      window.setTimeout(tick, 60);
      return;
    }
    const target = h ?? main;
    if (!target) return;
    unpin();
    if (main) main.scrollTop = 0;
    if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
    target.focus({ preventScroll: true });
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
    const off = target.getBoundingClientRect().top - main.getBoundingClientRect().top - REVEAL_TOP;
    if (Math.abs(off) > 1) main.scrollTop += off;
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

/** Scrolls the card with this heading into view and puts focus on its heading (waits for the screen to draw it). The
 * heading's focus ring is the one sign of arrival. */
export function reveal(heading: string): void {
  const t0 = performance.now();
  const tick = () => {
    const main = document.getElementById('main');
    const h = main ? Array.from(main.querySelectorAll('h2, h3')).find((e) => (e.textContent ?? '').replace(/\s+/g, ' ').trim() === heading) : undefined;
    if (!main || !h) {
      if (performance.now() - t0 < 4000) window.setTimeout(tick, 60);
      return;
    }
    pin(main, (h.closest('.card') as HTMLElement | null) ?? (h as HTMLElement));
    const hEl = h as HTMLElement;
    if (!hEl.hasAttribute('tabindex')) hEl.setAttribute('tabindex', '-1');
    hEl.focus({ preventScroll: true });
  };
  window.setTimeout(tick, 0);
}

// ---- Recently visited (for the palette before anything is typed) ------------------------------------------------------

const RECENT_KEY = 'tb.recent';
const RECENT_DEFAULT = ['s:/', 's:/ask', 's:/library', 's:/review', 's:/operations'].filter((id) => inSquarePlace(id.slice(2))); // TensorSquare fork

/** Notes a visit to the place an address shows (kept in this browser only; never required). */
export function noteVisit(href: string): void {
  const d = locate(href);
  if (!d) return;
  try {
    const prev = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]') as unknown;
    const ids = Array.isArray(prev) ? prev.filter((x): x is string => typeof x === 'string' && x !== d.id) : [];
    localStorage.setItem(RECENT_KEY, JSON.stringify([d.id, ...ids].slice(0, 8)));
  } catch {
    /* storage unavailable: the default list is used */
  }
}

/** The places visited most recently, then the everyday screens and Operations, up to `n`. */
export function recentDestinations(n = 5, here?: string): { items: Destination[]; fromHistory: boolean } {
  const current = here ? locate(here)?.id : undefined;
  let ids: string[] = [];
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]') as unknown;
    if (Array.isArray(raw)) ids = raw.filter((x): x is string => typeof x === 'string');
  } catch {
    ids = [];
  }
  const byId = new Map(DESTINATIONS.filter(offeredHere).map((d) => [d.id, d])); // TensorSquare fork (docs/fork-ledger.md)
  const seen = ids.filter((id) => id !== current).map((id) => byId.get(id)).filter((d): d is Destination => !!d);
  // Topped up with the everyday screens, so the list is useful from the first visit.
  const items = [...seen, ...RECENT_DEFAULT.filter((id) => id !== current).map((id) => byId.get(id)!).filter((d) => !seen.includes(d))].slice(0, n);
  return { items, fromHistory: seen.length > 0 };
}

/** A signpost's address, as precise as the place that answers it: a whole tab where one card is the fix opens that
 * card ("work has waited": add a trigger that wakes a worker), and a check opens the card that shows it. The server
 * points every operations check at Backups; the integrity check and disk space are shown with the service. */
export function signpostHref(a: { href: string; title: string }): string {
  if (SQUARE && a.href === '/operations?tab=workers') return a.href; // TensorSquare fork (docs/fork-ledger.md)
  if (a.href === '/operations?tab=workers') return '/operations?tab=workers&show=Wake%20a%20worker';
  if (a.href.startsWith('/operations?tab=restore') && /integrity|disk/i.test(a.title)) return '/operations?tab=system&show=Service';
  return a.href;
}

// ---- The phone's tab bar ---------------------------------------------------------------------------------------------

/** The phone's tab bar (beside Menu), as shipped: the screens used most. */
export const PHONE_TAB_BAR = squareTabBar(['/', '/ask', '/library', '/operations']); // TensorSquare fork

const TAB_BAR_KEY = 'tb.tabbar';

/** The four screens the owner chose for this phone's tab bar (Customize navigation), else the shipped four. Kept in this
 * browser only: a tab bar suits the device it is on. */
export function savedTabBar(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(TAB_BAR_KEY) ?? 'null') as unknown;
    if (Array.isArray(raw) && raw.length === PHONE_TAB_BAR.length && new Set(raw).size === raw.length && raw.every((to) => SCREENS.some((s) => s.to === to))) return squareTabBar(raw as string[], PHONE_TAB_BAR); // TensorSquare fork (docs/fork-ledger.md)
  } catch {
    /* storage unavailable: the shipped four */
  }
  return PHONE_TAB_BAR;
}

/** Keeps this phone's tab bar (null: back to the shipped four). False when this browser couldn't keep it (QC420-4). */
export function saveTabBar(bar: string[] | null): boolean {
  try {
    if (bar && bar.join() !== PHONE_TAB_BAR.join()) localStorage.setItem(TAB_BAR_KEY, JSON.stringify(bar));
    else localStorage.removeItem(TAB_BAR_KEY);
    return true;
  } catch {
    /* storage unavailable or full: the choice lasts until the page is reloaded (the caller says so) */
    return false;
  }
}
