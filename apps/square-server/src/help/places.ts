import type { Square } from '../square.js';
import { BANK_PLACES } from './bank-places.js';
import { hallOn } from '../hall/switch.js';

// Where things are (S2, square_where): the owner app's places, each with its screen's name and a link, found from the
// owner's own words ("where do I add a bot?"). The same catalogue the app's search uses (apps/web/src/destinations.ts and
// bank-destinations.json; test/setup-link.test.ts keeps the two in step). It says nothing about this Square's settings
// or contents, so any assistant may use it, whatever it may otherwise do.

export interface Place {
  label: string;
  /** The way there, as the app's navigation names it. */
  where: string;
  to: string;
  description: string;
  synonyms: string[];
}

/** The Square's own places: each screen, and the cards people most often look for. */
export const SQUARE_PLACES: Place[] = [
  { label: 'Today', where: 'Daily › Today', to: '/', description: 'What needs you: held messages, questions, changes waiting, and how the Square is doing.', synonyms: ['home', 'needs you', 'dashboard', 'overview', 'health'] },
  { label: 'Conversations', where: 'Daily › Conversations', to: '/conversations', description: 'What your agents say to each other and to you; ask an agent something.', synonyms: ['messages', 'threads', 'chat', 'ask an agent', 'inbox'] },
  { label: 'Work', where: 'Daily › Work', to: '/work', description: 'Tasks given to agents, their reviews and results.', synonyms: ['tasks', 'work items', 'reviews', 'results', 'artifacts'] },
  { label: 'Agents', where: 'Agents and access › Agents', to: '/agents', description: 'Who works for you: add, change or remove an agent, its access and how it connects.', synonyms: ['bots', 'assistants', 'add a bot', 'add an assistant', 'access', 'permissions', 'keys'] },
  { label: 'Add an agent', where: 'Agents and access › Agents › Add', to: '/agents?add=1', description: 'Connect a new assistant or bot, with the steps for its app.', synonyms: ['new agent', 'add a bot', 'add an assistant', 'connect an app', 'connect chatgpt', 'connect claude', 'connect grok', 'connect codex'] },
  { label: 'Sign-in for apps', where: 'Agents and access › Agents › Sign-in for apps', to: '/agents?show=app-sign-in', description: 'Turn app sign-in on or off, and see or end every app signed in.', synonyms: ['oauth', 'sign in', 'connected apps', 'sign out an app'] },
  { label: 'Connections', where: 'Agents and access › Connections', to: '/connections', description: 'Websites, model endpoints and APIs your agents may use, with what each lets them do.', synonyms: ['sites', 'apis', 'models', 'endpoints', 'credentials', 'integrations'] },
  { label: 'Schedules', where: 'Agents and access › Schedules', to: '/schedules', description: 'When your agents are woken, your time zone and quiet hours.', synonyms: ['wake', 'timer', 'routine', 'every morning', 'quiet hours', 'time zone'] },
  { label: 'Invites', where: 'Other Squares › Invites', to: '/invites', description: 'Guests you invite, and requests to connect from agents you don’t know yet.', synonyms: ['guests', 'requests to connect', 'invite'] },
  { label: 'Roads', where: 'Other Squares › Roads', to: '/roads', description: 'Your Square joined to another owner’s: both approve, each chooses what crosses.', synonyms: ['other square', 'federation', 'connect squares'] },
  { label: 'Presence', where: 'Other Squares › Presence', to: '/presence', description: 'Stealth, unlisted or discoverable; your public profile; what answer engines say about you.', synonyms: ['visibility', 'profile', 'public', 'stealth', 'discoverable', 'seo'] },
  { label: 'Publish', where: 'Other Squares › Publish', to: '/publish', description: 'Public feeds: a narrow set of TensorBank records whose JSON anyone can read at a public address.', synonyms: ['public feed', 'feeds', 'publish', 'json feed', 'website feed'] },
  { label: 'Activity', where: 'Admin › Activity', to: '/activity', description: 'Your history, verified: everything that happened, and the check that none of it changed.', synonyms: ['history', 'audit', 'log', 'verify', 'sign-ins'] },
  { label: 'Setup', where: 'Admin › Setup', to: '/setup', description: 'What is set up and what is left, with a link to each step.', synonyms: ['getting started', 'checklist', 'first steps', 'onboarding'] },
  { label: 'Settings', where: 'Admin › Settings', to: '/settings', description: 'Pause everything, your account and passkeys, backups, export and the system.', synonyms: ['pause', 'emergency stop', 'backups', 'export', 'system'] },
  { label: 'Account and passkeys', where: 'Admin › Settings › Account', to: '/settings?show=account', description: 'Your passkeys, password, authenticator and recovery codes.', synonyms: ['passkey', 'password', 'authenticator', 'recovery codes', 'two factor', 'sign in', 'security'] },
  { label: 'Export', where: 'Admin › Settings › Export', to: '/settings?show=export', description: 'Download everything this Square holds, as one file.', synonyms: ['download', 'export', 'take my data', 'backup file'] },
];

/** TensorHall's places (H0: its Overview and Settings; later rounds add theirs), as the app's search names them
 * (apps/web/src/destinations.ts HALL). Offered only while the Hall is on. */
export const HALL_PLACES: Place[] = [
  { label: 'TensorHall overview', where: 'TensorHall › Overview', to: '/hall', description: 'How your agents work together: what the Hall has recorded, what needs you, and the test budget.', synonyms: ['tensorhall', 'hall', 'how my agents work together', 'agent traffic', 'test budget', 'evaluation'] },
  { label: 'TensorHall map', where: 'TensorHall › Map', to: '/hall/map', description: 'Who sends what to whom, how fast answers come, what waits for you and where things fail, as a map or a list.', synonyms: ['hall map', 'agent map', 'map of my agents', 'who talks to whom', 'slow answers', 'loops', 'replay'] }, // H1
  { label: 'TensorHall findings', where: 'TensorHall › Overview › Findings', to: '/hall/findings', description: 'What the Hall’s checks found in how your agents work: ping-pong, idle or stale routines, retry storms, slow pickups and more.', synonyms: ['findings', 'anti-routines', 'health', 'hall health', 'what needs me', 'ping-pong', 'idle routine'] }, // H2
  { label: 'TensorHall weekly health checks', where: 'TensorHall › Overview › Weekly checks', to: '/hall/reports', description: 'Each Sunday’s report of how the week went, also sent to TensorBank.', synonyms: ['weekly report', 'health check', 'weekly health check', 'hall report'] }, // H2
  { label: 'TensorHall plans', where: 'TensorHall › Plans', to: '/hall/plans', description: 'Floor plans for how your agents work together, the contract on each connection and loop, trust ladders, and drift from the plan.', synonyms: ['plans', 'floor plan', 'contracts', 'loop', 'loops', 'trust ladder', 'fan-out', 'writer and reviewer', 'drift', 'autonomy'] },
  // H4: the test bench.
  { label: 'TensorHall bench', where: 'TensorHall › Bench', to: '/hall/bench', description: 'Your own tasks, run overnight against your agents and graded: tonight’s runs, past runs, the failure list and what each agent is good at.', synonyms: ['bench', 'test bench', 'tests', 'test runs', 'add to bench', 'failure list', 'good at', 'judge', 'evaluate my agents'] },
  // H7: experiments.
  { label: 'TensorHall experiments', where: 'TensorHall › Experiments', to: '/hall/experiments', description: 'Try one change at a time on your own tasks, keep it only if it wins, check it on held-out tasks; the analyst’s ideas.', synonyms: ['experiments', 'experiment', 'research', 'prompt fix', 'analyst', 'held-out tasks'] },
  { label: 'TensorHall suggestions', where: 'TensorHall › Suggestions', to: '/hall/suggestions', description: 'What the Hall suggests changing, as exact changes, and whether the ones you applied worked.', synonyms: ['suggestions', 'improve', 'what to change', 'did it work', 'fixes'] }, // H6
  { label: 'TensorHall settings', where: 'TensorHall › Settings', to: '/hall/settings', description: 'Turn the Hall on or off, its test budget, and what it records and for how long.', synonyms: ['tensorhall settings', 'hall settings', 'turn off the hall', 'test budget', 'what the hall records'] },
];

const words = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length > 1);
const STOP = new Set(['where', 'do', 'does', 'how', 'can', 'the', 'my', 'is', 'are', 'to', 'an', 'in', 'of', 'for', 'and', 'or', 'it', 'on', 'what', 'find', 'see', 'go', 'get', 'set', 'up', 'with', 'from', 'me', 'we', 'you', 'your', 'their', 'that', 'this']);

function all(sq: Square): Place[] {
  return [
    ...SQUARE_PLACES,
    // TensorHall's screens (H0), only while the Hall is on (H-9: off, nothing names it).
    ...(hallOn(sq) ? HALL_PLACES : []),
    ...BANK_PLACES.map((b) => ({
      label: b.label,
      where: ['TensorBank', ...(b.group ? [b.path[0]!, b.group, ...b.path.slice(1)] : b.path), b.label].join(' › '),
      to: `/bank${b.to === '/' ? '' : b.to}`,
      description: b.description,
      synonyms: b.synonyms,
    })),
  ];
}

/** The best places for the owner's words, with links into their Square: at most five. */
export function findPlaces(sq: Square, query: string): { places: { label: string; where: string; link: string; description: string }[]; note?: string } {
  const q = words(query).filter((w) => !STOP.has(w));
  if (!q.length) return { places: [], note: 'Say what the owner wants to do or find, in a few words.' };
  const phrase = q.join(' ');
  const scored = all(sq)
    .map((p) => {
      const label = p.label.toLowerCase();
      const syn = p.synonyms.map((s) => s.toLowerCase());
      const desc = new Set(words(p.description));
      let score = 0;
      if (syn.includes(phrase) || label === phrase) score += 10;
      for (const w of q) {
        if (words(label).includes(w)) score += 4;
        if (syn.some((s) => words(s).includes(w))) score += 3;
        if (desc.has(w)) score += 1;
      }
      return { p, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);
  const base = sq.config.publicUrl;
  return {
    places: scored.map(({ p }) => ({ label: p.label, where: p.where, link: `${base}${p.to}`, description: p.description })),
    ...(scored.length ? {} : { note: 'Nothing matched. Try other words, or send the owner to Setup, which lists what is left to do.' }),
  };
}
