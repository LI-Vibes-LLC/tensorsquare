// Everything the screens can read and do, said once in plain words, so that an agent of the owner can do it too (src/agents.ts).
// The screens' own lists are `reads` and `acts` in src/app.ts. test/agents-catalog.test.ts holds the two together: what is new there has to be said here, or stand under ALONE with the reason why not.

import type { Parts } from './square/parts.ts';

/** The parts of the Square an agent may be let into, or not. */
export const AREAS = {
  tasks: { name: 'Tasks and questions', holds: 'What runs in T3 Code, answers to waiting agents, wishes for leftover plan', at: 'make' },
  memory: { name: 'TensorBank', holds: 'Decisions, rules, promises, and what was said about them', at: 'bank' },
  drafts: { name: 'Drafts and posts', holds: 'Posts, graphics, articles and videos in Share', at: 'share' },
  shows: { name: 'The Night Shift and model tests', holds: 'Episodes, votes, two models on the same job', at: 'tests' },
  people: { name: 'Replies and people', holds: 'What people said, the Stranger, the people in your Square', at: 'hear' },
  numbers: { name: 'Guesses and numbers', holds: 'Calls, views, followers, the board', at: 'learn' },
  loop: { name: 'The Loop and feedback', holds: 'Goals, ideas, tests, feedback for apps you use', at: 'loop' },
  github: { name: 'GitHub', holds: 'The repositories you follow and the roadmap. It only ever reads there', at: 'github' },
  site: { name: 'Your website', holds: 'Pages, previews, what is public', at: 'site' },
  settings: { name: 'Settings', holds: 'Switches, your voice, what runs by itself', at: 'settings' },
  doors: { name: 'Connections, copies and versions', holds: 'T3 Code, agents and bots, signed-in browsers, backups, new versions', at: 'settings' },
} as const;
export type Area = keyof typeof AREAS;

/** What stands in a field. `text` is words. The others are turned into what they are before anything reads them, or refused (src/fields.ts): so "false" is never a yes, and an id with a space behind it is never another one.
 * `stamp` names a version and is no news to anybody, `value` is a number or words, `json` holds several things. All the rest are ids: each names one thing, of that kind and no other. What it is called is looked up by that kind alone. */
export type Kind = 'text' | 'bool' | 'num' | 'int' | 'time' | 'json' | 'stamp' | 'value' | Thing;
export type Thing = 'piece' | 'episode' | 'test' | 'page' | 'idea' | 'aim' | 'find' | 'finding' | 'placed' | 'move' | 'pack' | 'packidea' | 'heard' | 'visit' | 'block' | 'call' | 'five' | 'question' | 'wish' | 'notice' | 'machine' | 'thread' | 'place' | 'project' | 'fact' | 'words' | 'memory' | 'change' | 'repo' | 'issue' | 'connection' | 'session';
/** What it is, in words, and its kind where it is not text. One that has to be there begins with a star. */
export type Field = string | [Kind, string];
type Fields = Record<string, Field>;
export const says = (f: Field): string => (typeof f === 'string' ? f : f[1]);
export const kindOf = (f: Field): Kind => (typeof f === 'string' ? 'text' : f[0]);
export interface Entry {
  area: Area;
  /** What it does, as the owner would say it. */
  title: string;
  with?: Fields;
  /** Other words people use for it, for the search. */
  also?: string;
  /** The place in the app, when it is not the one of its area. */
  at?: string;
}
export interface Look extends Entry {
  /** It holds what other people wrote. */
  others?: true;
}
export interface Act extends Entry {
  /** Why it wants the owner's word, whoever may do the rest: it cannot be taken back, the world sees it, it speaks for the owner, it opens something, or it starts an agent that asks nobody. What it comes to may hang on how things stand, so it is asked with the Square at hand. */
  word?: string | ((b: Record<string, any>, d: Parts) => string | null);
  /** It only finds something out. */
  reads?: true;
  /** It only begins with this press, and goes on by itself. So nobody says that it is done. */
  begins?: true;
}

const ID = (kind: Kind, what: string): Field => [kind, `*the id of the ${what}`];
const REV: Field = ['stamp', '*rev, as look showed it'];
const TAKES: Field = ['stamp', '*takes, as look showed it'];
const SEEN: Field = ['stamp', '*seen, as look showed it'];
const PLACE = { machine: ['machine', '*machine id, from look make'], t3Project: ['place', '*project id, from look make'] } satisfies Fields;
const PUBLIC = 'the world sees it', GONE = 'it cannot be taken back', YOURS = 'it speaks for the owner', DOOR = 'it opens something', SPENDS = 'it spends by itself from then on';
/** Every agent the Square starts with more freedom than "asks before each change" (mode auto in src/t3.ts, src/square/loop.ts, src/square/stranger.ts). */
const AUTO = 'it starts an agent that does not ask before each step';
const row = (d: Parts, sql: string, ...v: unknown[]) => d.db.get(sql, ...v.map((x) => String(x ?? '')));
/** A message in a task looks like the owner's there. */
export const WAITS = 'that task waits for an answer, and this would be taken for one';
/** What the owner themselves decided is theirs to change. What an agent decided by itself, or the clock, is not that. */
const TAKES_BACK = 'it takes back what the owner decided', byAgent = (v: unknown) => String(v ?? '').startsWith('agent:');
const undoes = (...states: string[]) => (b: Record<string, any>, d: Parts): string | null => {
  const i = row(d, 'SELECT state, via, said, queued_by, trial FROM ideas WHERE id = ?', b.id);
  if (!i || !states.includes(i.state) || byAgent(i.via)) return null;
  if (i.state === 'queued') return i.queued_by === 'auto' ? null : TAKES_BACK;
  // Two weeks went by, or the test itself said no.
  return i.said === 'You did not get to it' || (i.state === 'no' && !i.said && JSON.parse(i.trial ?? 'null')?.worked === 'no') ? null : TAKES_BACK;
};
/** Recordings, films and pictures belong to the thing they were made for, and some changes throw them away. */
const films = (b: Record<string, any>, d: Parts): string | null => (row(d, 'SELECT 1 x FROM files WHERE owner = ?', b.id) ? 'a recording, a film or a picture was made for it, and that may go' : null);
const SAW = 'it says that the owner saw it';
/** An idea to build is tried by such an agent. One to write about, or for a week of the owner's own, is not. */
const tries = (b: Record<string, any>, d: Parts) => (row(d, 'SELECT kind FROM ideas WHERE id = ?', b.id)?.kind === 'build' ? AUTO : null);

export const LOOKS: Record<string, Look> = {
  make: { area: 'tasks', title: 'Tasks, questions that wait, projects and machines', others: true },
  agents: { area: 'tasks', title: 'Which agents and models can run on a machine', with: { machine: ['machine', '*machine id'] } },
  talk: { area: 'tasks', title: 'What was said in one task', with: { machine: ['machine', '*machine id'], thread: ['thread', '*thread_id'] }, others: true },
  bank: { area: 'memory', title: 'What is settled, proposed or old', with: { part: 'facts, open or old', project: ['project', 'a project key'], limit: ['int', 'how many'] }, others: true },
  source: { area: 'memory', title: 'One decision with its history, or what is in force on a subject', with: { id: ['memory', 'the id of a decision or of words'], project: ['project', 'a project key, with subject'], subject: 'what it is about' }, others: true },
  search: { area: 'memory', title: 'Search the memory of every project', with: { q: '*what to look for' }, others: true },
  given: { area: 'memory', title: 'Which tasks were given one decision', with: { fact: ID('fact', 'decision') } },
  heard: { area: 'memory', title: 'Which decisions one task had', with: { thread: ['thread', '*thread_id'] } },
  forgets: { area: 'memory', title: 'What would go along if something was forgotten', with: { fact: ['fact', 'the id of a decision'], evidence: ['words', 'or the id of words'] } },
  told: { area: 'memory', title: 'What an agent reads first in a project', with: { project: ['project', '*project key'] } },
  notes: { area: 'memory', title: 'What agents and bots wrote into the memory', others: true },
  knows: { area: 'memory', title: 'How many rules and decisions a project has', with: { project: ['project', '*project key'] } },
  asks: { area: 'memory', title: 'Other ways to ask about one decision', with: { fact: ID('fact', 'decision') } },
  share: { area: 'drafts', title: 'The drafts and posts', with: { older: ['num', 'how many posted ones'] }, others: true },
  piece: { area: 'drafts', title: 'One draft, whole, with its rev and takes', with: { id: ID('piece', 'draft') }, others: true },
  night: { area: 'shows', title: 'The Night Shift episodes', with: { older: ['int', 'how many'] }, at: 'share' },
  episode: { area: 'shows', title: 'One episode, whole, with its rev and takes', with: { id: ID('episode', 'episode') }, at: 'share' },
  tests: { area: 'shows', title: 'The model tests and your models' },
  test: { area: 'shows', title: 'One model test, whole, with its rev', with: { id: ID('test', 'test') } },
  hear: { area: 'people', title: 'What people said, asked and wanted, and the visits of the Stranger', with: { older: ['int', 'how many'] }, others: true },
  blocks: { area: 'people', title: 'The people in the Square', at: 'share' },
  learn: { area: 'numbers', title: 'Calls, guesses, scores, patterns and goals', with: { older: ['num', 'how many settled calls'] } },
  five: { area: 'tasks', title: 'The questions of today’s five minutes', at: 'five', others: true },
  loop: { area: 'loop', title: 'Goals, ideas, the queue, what was brought in and what came of it', others: true },
  idea: { area: 'loop', title: 'One idea, whole, with its seen', with: { id: ID('idea', 'idea') }, others: true },
  packs: { area: 'loop', title: 'Feedback you are writing for an app you use', at: 'packs', others: true },
  github: { area: 'github', title: 'Repositories, issues, pull requests and the roadmap', others: true },
  issue: { area: 'github', title: 'One issue, whole', with: { repo: ['repo', '*owner/name'], n: ['int', '*its number'] }, others: true },
  site: { area: 'site', title: 'The website, its pages and what waits' },
  settings: { area: 'settings', title: 'Every switch, the machines, the connections and the version' },
  rights: { area: 'settings', title: 'What agents may do here, what waits for a yes, and what they did', also: 'permissions allowed access rights undo' },
  updates: { area: 'doors', title: 'The version in use, whether a newer one is ready, and the older ones kept here', also: 'versions rollback' },
  wayback: { area: 'doors', title: 'What stays and what goes on the way back to an older version, with its seen', with: { to: '*the older version, from look updates' }, also: 'rollback go back downgrade' },
  setup: { area: 'settings', title: 'What of the setup is done and what is next', at: 'make', also: 'onboarding getting started' },
  t3here: { area: 'doors', title: 'Whether T3 Code runs on this machine, and its address' },
  waiting: { area: 'tasks', title: 'How many agents wait for an answer' },
  find: { area: 'tasks', title: 'Find anything by its words: tasks, drafts, people, ideas, tests, decisions', with: { q: '*what to look for' }, others: true },
  how: { area: 'settings', title: 'How something is done here', with: { q: '*the question' } },
};

const EMPTY = (v: unknown) => v === undefined || v === null || v === '';
/** Settings that open a door, or spend by themselves once they are on. */
const OPENS: Record<string, string> = { botDoor: DOOR, nights: SPENDS, loop: SPENDS, stranger: SPENDS, leftovers: SPENDS };
/** And what decides how the drafts sound, what may never go out, and what the Stranger is sent to do. */
const SAYS: Record<string, string> = { voice: 'it changes the voice of every draft', neverSay: 'it changes what may never go out', strangerAddress: 'an agent is sent there', strangerGoal: 'an agent is sent to do it' };
export function settingWord(patch: Record<string, any>): string | null {
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (OPENS[k] && v === true) return OPENS[k]!;
    if (SAYS[k]) return SAYS[k]!;
    if (k === 'updates' && v === 'night') return 'new versions would install themselves';
    if (k === 'nightlyCap' || k === 'leftoverReserve') return 'it changes how much is spent by itself';
    if (k === 'startMode' && v !== 'approval-required') return 'new tasks would ask less';
  }
  return null;
}

export const ACTS: Record<string, Act> = {
  'question/answer': { area: 'tasks', title: 'Answer an agent that waits', with: { id: ID('question', 'question'), answers: ['json', '*{question id: answer}'] }, word: YOURS, also: 'reply waiting question decide' },
  'question/later': { area: 'tasks', title: 'Put a question off', with: { id: ID('question', 'question'), hours: ['num', '*1 to 168'] }, word: 'the owner does not see it until then', also: 'snooze postpone' },
  'task/start': { area: 'tasks', begins: true, title: 'Start a task in T3 Code', with: { ...PLACE, t3Project: ['place', 'project id; empty for none'], message: '*what should happen', agent: 'from look agents', model: 'from look agents', worktree: ['bool', 'true: in its own copy'], mode: 'approval-required (usual), auto-accept-edits or auto' }, word: (b) => (EMPTY(b.mode) || b.mode === 'approval-required' ? null : 'it would work without asking'), also: 'new run agent begin work' },
  'task/say': { area: 'tasks', title: 'Say something to a running task', with: { machine: ['machine', '*machine id'], thread: ['thread', '*thread_id'], text: '*the message' }, word: (b, d) => {
    if (EMPTY(b.thread)) return null;
    const t = row(d, 'SELECT t.waiting, t.status, t.asks, EXISTS(SELECT 1 FROM questions q WHERE q.machine = t.machine AND q.thread_id = t.thread_id AND q.state NOT IN (\'answered\',\'gone\')) AS open FROM tasks t WHERE t.machine = ? AND t.thread_id = ?', b.machine, b.thread);
    // One that nobody here knows may be waiting too.
    return !t || t.waiting || t.open || t.status === 'waiting' || t.asks ? WAITS : null;
  }, also: 'message tell send' },
  'task/stop': { area: 'tasks', title: 'Stop a task', with: { machine: ['machine', '*machine id'], thread: ['thread', '*thread_id'] }, also: 'cancel interrupt end' },
  'wish/add': { area: 'tasks', title: 'Add a wish for leftover plan', with: { text: '*what you wish for' }, also: 'leftovers unused allowance' },
  'wish/drop': { area: 'tasks', title: 'Take a wish off the list', with: { id: ID('wish', 'wish') }, word: (b, d) => (byAgent(row(d, 'SELECT via FROM wishes WHERE id = ?', b.id)?.via) ? null : GONE) },
  'plan/type': { area: 'tasks', title: 'Say how much of a plan is used', with: { plan: '*its name', used: ['num', '*percent'], hoursLeft: ['num', '*hours until it resets'] }, also: 'leftovers allowance weekly limit' },
  'five/skip': { area: 'tasks', title: 'Skip a question of the five minutes', with: { id: ID('five', 'question') }, word: films, at: 'five' },
  'trouble/hide': { area: 'tasks', title: 'Say that a notice was seen', with: { id: ID('notice', 'notice') }, word: SAW },

  'bank/ask': { area: 'memory', title: 'Ask what was decided, promised or said', with: { q: '*the question', project: ['project', 'only in this project'], asOf: ['time', 'as it was then, in milliseconds'] }, reads: true },
  'bank/settle': { area: 'memory', title: 'Settle a decision, rule, promise or lesson', with: { project: ['project', '*project key, or everywhere'], kind: 'decision (usual), rule, promise or lesson', subject: '*what it is about', statement: '*the decision in one sentence', value: 'the amount, name or path', exception: 'what it does not cover', because: 'why', due: ['time', 'for a promise, in milliseconds'], replaces: ['fact', 'the id of the proposal or decision it replaces'] }, word: YOURS, also: 'rule remember decide save hold from now on accept proposal all agents every project' },
  'bank/learn': { area: 'memory', title: 'Say which decision answers a question', with: { q: '*the question', id: ID('fact', 'decision'), head: ['stamp', 'its newest version, from bank/ask'] }, word: YOURS },
  'bank/unmiss': { area: 'memory', title: 'Let go of a question the memory could not answer', with: { ids: ['json', '*list of ids, from look bank'] } },
  'bank/retire': { area: 'memory', title: 'Take a decision out of force', with: { id: ID('fact', 'decision'), why: '*why' }, word: YOURS, also: 'delete remove rule decision end' },
  'bank/undo': { area: 'memory', title: 'Undo a change in the memory', with: { id: ['change', '*the id of the change, from look bank'] }, word: YOURS },
  'bank/forget': { area: 'memory', title: 'Forget words everywhere, for good', with: { fact: ['fact', 'the id of a decision'], evidence: ['words', 'or the id of words'], seen: ['stamp', '*seen, from look forgets'] }, word: GONE, also: 'delete erase remove privacy' },
  'bank/project': { area: 'memory', title: 'Rename a project, open it to drafts, or pause saving', with: { key: ['project', '*project key'], name: 'its name', shareable: ['bool', 'true: drafts may be made from it'], savingPaused: ['bool', 'true or false'] }, word: (b) => (b.shareable === true ? 'drafts for the public would be made from it' : null), also: 'shareable share pause saving' },
  'bank/link': { area: 'memory', title: 'Let two projects read each other’s memory, or not', with: { a: ['project', '*project key'], b: ['project', '*project key'], on: ['bool', '*true or false'] }, word: (b) => (b.on === true ? DOOR : null) },
  'ripple/tell': { area: 'memory', title: 'Tell tasks that a decision they had has changed', with: { id: ID('fact', 'decision') }, at: 'learn' },
  'ripple/done': { area: 'memory', title: 'Say that a changed decision needs nobody told', with: { id: ID('fact', 'decision') }, at: 'learn' },

  'share/make': { area: 'drafts', begins: true, title: 'Have a draft made from real work', with: { kind: '*post, article, graphic or video', about: 'the direction. It steers and proves nothing', count: ['num', '1 to 3 posts'] }, also: 'write create draft tweet content' },
  'share/retry': { area: 'drafts', begins: true, title: 'Try again after an empty draft', with: { id: ID('piece', 'draft') } },
  'share/edit': { area: 'drafts', title: 'Change the words of a draft', with: { id: ID('piece', 'draft'), patch: ['json', '*any of title, text, headline, markdown, script, alt, beats'], rev: REV }, word: (b, d) => films(b, d) ?? (row(d, 'SELECT status FROM pieces WHERE id = ?', b.id)?.status === 'picked' ? 'the owner picked it as it is' : null), also: 'rewrite shorten' },
  'share/revise': { area: 'drafts', begins: true, title: 'Have a draft changed', with: { id: ID('piece', 'draft'), change: ['value', '*what to change, or the number of a suggestion'], rev: REV }, word: films },
  'share/pick': { area: 'drafts', title: 'Pick a draft to post by hand', with: { id: ID('piece', 'draft'), rev: REV, takes: TAKES }, also: 'approve choose ready' },
  'share/open': { area: 'drafts', title: 'Let bots read a picked draft and guess on it', with: { id: ID('piece', 'draft'), on: ['bool', '*true or false'], rev: REV }, word: (b) => (b.on === true ? DOOR : null) },
  'share/posted': { area: 'drafts', title: 'Say that a post is out, with its link', with: { id: ID('piece', 'draft'), url: '*the link', rev: REV, takes: TAKES }, also: 'published link' },
  'share/link': { area: 'drafts', title: 'Correct the link of a post', with: { id: ID('piece', 'draft'), url: '*the link' } },
  'share/bin': { area: 'drafts', title: 'Throw a draft away', with: { id: ID('piece', 'draft'), rev: REV, takes: TAKES }, word: GONE, also: 'delete remove' },
  'share/guess': { area: 'drafts', title: 'Guess how many views a draft will get', with: { id: ID('piece', 'draft'), views: ['num', '*a number'], because: 'why', rev: REV } },
  'share/number': { area: 'drafts', title: 'Write down a number of a post', with: { id: ID('piece', 'draft'), name: '*views, likes, replies or reposts', value: ['num', '*the number'] }, also: 'views likes measure' },

  'night/make': { area: 'shows', begins: true, title: 'Have a Night Shift episode made', at: 'share' },
  'night/blank': { area: 'shows', title: 'Begin an empty episode', at: 'share' },
  'night/edit': { area: 'shows', title: 'Change an episode', with: { id: ID('episode', 'episode'), patch: ['json', '*any of title, beats, options'], rev: REV }, word: films, at: 'share' },
  'night/approve': { area: 'shows', title: 'Approve an episode', with: { id: ID('episode', 'episode'), rev: REV }, at: 'share' },
  'night/reopen': { area: 'shows', title: 'Open an approved episode again', with: { id: ID('episode', 'episode'), rev: REV, takes: TAKES }, word: TAKES_BACK, at: 'share' },
  'night/posted': { area: 'shows', title: 'Say that an episode is out, with its link', with: { id: ID('episode', 'episode'), url: '*the link', rev: REV, takes: TAKES }, at: 'share' },
  'night/votes': { area: 'shows', title: 'Write down the votes so far', with: { id: ID('episode', 'episode'), a: ['num', '*votes for A'], b: ['num', '*votes for B'] }, at: 'share' },
  'night/close': { area: 'shows', title: 'Close a vote and say who won', with: { id: ID('episode', 'episode'), pick: 'a or b, for a tie' }, word: GONE, at: 'share' },
  'night/start': { area: 'shows', begins: true, title: 'Start the task that won', with: { id: ID('episode', 'episode'), ...PLACE }, at: 'share' },
  'night/site': { area: 'shows', title: 'Make a page of an episode for the website', with: { id: ID('episode', 'episode'), rev: REV }, at: 'share' },
  'night/tellsite': { area: 'shows', begins: true, title: 'Tell the website how a vote ended', with: { id: ID('episode', 'episode') }, word: PUBLIC, at: 'share' },
  'night/bin': { area: 'shows', title: 'Throw an episode away', with: { id: ID('episode', 'episode'), rev: REV, takes: TAKES }, word: GONE, at: 'share' },
  'tests/make': { area: 'shows', title: 'Begin a model test', with: { title: 'its name', heard: ['heard', 'the id of the wish it came from'] }, also: 'compare models versus' },
  'tests/edit': { area: 'shows', title: 'Set up a model test, or change what is said about it', with: { id: ID('test', 'test'), title: 'its name', question: 'what people vote on', prompt: 'what both are told', minutes: ['num', '5 to 240'], models: ['json', 'one or two of {name, agent, model}'], machine: ['machine', 'machine id'], t3Project: ['place', 'project id'], words: ['json', 'afterwards {A, B}: {summary, wrong}'], notes: ['json', 'afterwards, a list of lines'], rev: REV } },
  'tests/start': { area: 'shows', begins: true, title: 'Run a model test', with: { id: ID('test', 'test'), rev: REV }, word: AUTO },
  'tests/resume': { area: 'shows', begins: true, title: 'Go on with a model test that stopped', with: { id: ID('test', 'test'), rev: REV }, word: AUTO },
  'tests/end': { area: 'shows', title: 'End the turn of one model', with: { id: ID('test', 'test'), letter: '*A or B', rev: REV } },
  'tests/again': { area: 'shows', title: 'Run a model test once more', with: { id: ID('test', 'test'), rev: REV }, word: AUTO },
  'tests/write': { area: 'shows', begins: true, title: 'Have the result of a model test described', with: { id: ID('test', 'test'), rev: REV } },
  'tests/show': { area: 'shows', title: 'Add a link, a film or words to what a model made', with: { id: ID('test', 'test'), on: ['bool', '*A, B or both'], value: '*the link or the words', alt: '*what it shows', rev: REV } },
  'tests/unshow': { area: 'shows', title: 'Take something out of what a model made', with: { id: ID('test', 'test'), n: ['int', '*which one, from 0'], rev: REV }, word: (b, d) => (((m) => m && (m.still || ['image', 'loop'].includes(m.type)))((JSON.parse(row(d, 'SELECT media FROM model_tests WHERE id = ?', b.id)?.media ?? '[]') as any[])[Number(b.n)]) ? GONE : null) },
  'tests/site': { area: 'shows', title: 'Make a page of a model test for the website', with: { id: ID('test', 'test'), rev: REV } },
  'tests/reveal': { area: 'shows', begins: true, title: 'Say on the website which model was which', with: { id: ID('test', 'test'), rev: REV }, word: PUBLIC },
  'tests/close': { area: 'shows', begins: true, title: 'Close the vote on the website', with: { id: ID('test', 'test'), rev: REV }, word: PUBLIC },
  'tests/bin': { area: 'shows', title: 'Throw a model test away', with: { id: ID('test', 'test'), rev: REV }, word: GONE },

  'hear/add': { area: 'people', title: 'Write down what somebody said', with: { kind: '*reply, request, question, conversation or mention', text: '*their exact words', handle: 'who', url: 'the link', platform: 'x, youtube or other', topic: 'two words for the wish', at: ['value', 'when'] }, also: 'request feature reply comment' },
  'hear/task': { area: 'people', begins: true, title: 'Turn a request into a task', with: { id: ID('heard', 'request'), ...PLACE, note: 'what to build' } },
  'hear/shipped': { area: 'people', title: 'Say that a request is out', with: { id: ID('heard', 'request'), what: '*what came out' } },
  'hear/reply': { area: 'people', begins: true, title: 'Have a reply drafted. You send it by hand', with: { id: ID('heard', 'message') } },
  'hear/done': { area: 'people', title: 'Put a message away', with: { id: ID('heard', 'message') } },
  'hear/old': { area: 'people', title: 'Put all old messages away' },
  'hear/back': { area: 'people', title: 'Bring messages back that were put away', with: { were: ['json', '*what putting them away gave back'] } },
  'stranger/visit': { area: 'people', begins: true, title: 'Send the Stranger to your public page', word: AUTO },
  'stranger/fix': { area: 'people', begins: true, title: 'Start a task for a problem the Stranger had', with: { id: ID('visit', 'visit'), i: ['int', '*which problem, from 0'], ...PLACE, note: 'what to do about it' } },
  'blocks/add': { area: 'people', title: 'Give somebody a block in the Square', with: { handle: '*their handle', why: '*what they did', consent: '*where they said yes', platform: 'x, youtube or other', heard: ['heard', 'the id of their request'] }, word: 'it names a person', at: 'share' },
  'blocks/remove': { area: 'people', title: 'Take somebody out of the Square', with: { n: ['int', '*the number of the block'], id: ID('block', 'block') }, word: GONE, at: 'share' },

  'learn/call': { area: 'numbers', title: 'Make a call: guess how something will turn out', with: { what: '*what is called', unit: '*views, sign-ups, likes, replies, days, dollars, hours, date or other', closesAt: ['time', '*when it is settled, in milliseconds'], family: 'kind', mine: ['value', 'a first guess, kept as the agent’s'], because: 'why', shown: ['bool', 'true: on the board'], market: 'a market on Polymarket' }, also: 'predict bet guess' },
  'learn/ask': { area: 'numbers', begins: true, title: 'Have your models guess on a call', with: { id: ID('call', 'call') } },
  'learn/show': { area: 'numbers', title: 'Put a call on the board, or take it off', with: { id: ID('call', 'call'), shown: ['bool', 'true or false'], market: 'the market' } },
  'learn/site': { area: 'numbers', title: 'Make a page of the board for the website', with: { seen: ['stamp', '*board, from look learn'] } },
  'learn/guess': { area: 'numbers', title: 'Guess on a call, in the agent’s own name', with: { id: ID('call', 'call'), value: ['value', '*the guess'], because: 'why' } },
  'learn/close': { area: 'numbers', title: 'Say how a call turned out', with: { id: ID('call', 'call'), result: ['value', '*the result'] }, word: GONE },
  'learn/drop': { area: 'numbers', title: 'Let a call go that is past its day', with: { id: ID('call', 'call') }, word: GONE },
  'learn/account': { area: 'numbers', title: 'Write down followers and other totals', with: { name: '*followers, verified_followers, home_views or subscribers', value: ['num', '*the number'] } },

  'loop/aim': { area: 'loop', title: 'Set or change a goal', with: { id: ['aim', 'to change one'], kind: '*build, reach or saved', title: '*what you are after', look: 'what to look for', proof: 'how it is measured', machine: ['machine', 'for build'], t3Project: ['place', 'for build'], repo: 'owner/name', auto: ['bool', 'true: tests without asking'], open: ['bool', 'true: bots may see it'], rev: ['stamp', 'its rev, to change one'] }, word: (b, d) => {
    const had = EMPTY(b.id) ? null : row(d, 'SELECT auto, open FROM aims WHERE id = ?', b.id);
    return b.auto ?? had?.auto ? SPENDS : b.open ?? had?.open ? DOOR : 'it says what agents should work for';
  }, also: 'goal objective aim' },
  'loop/active': { area: 'loop', title: 'Rest a goal, or wake it', with: { id: ID('aim', 'goal'), on: ['bool', '*true or false'] }, word: (b, d) => ((a) => (b.on !== true || !a ? null : a.auto ? SPENDS : a.open ? DOOR : null))(row(d, 'SELECT auto, open FROM aims WHERE id = ?', b.id)) },
  'loop/open': { area: 'loop', title: 'Let bots see a goal, or not', with: { id: ID('aim', 'goal'), on: ['bool', '*true or false'] }, word: (b) => (b.on === true ? DOOR : null) },
  'loop/dropaim': { area: 'loop', title: 'Take a goal away', with: { id: ID('aim', 'goal') }, word: GONE },
  'loop/unmove': { area: 'loop', title: 'Take back that something was put elsewhere', with: { id: ID('move', 'move') }, word: (b, d) => ((m) => (m && !byAgent(m.via) ? TAKES_BACK : null))(row(d, 'SELECT via FROM moves WHERE id = ?', b.id)) },
  'loop/bring': { area: 'loop', title: 'Bring in bookmarks, links or lines to learn from', with: { text: '*what to keep, one or many', aim: ['aim', 'the id of a goal'], one: ['bool', 'true: it is one thing'] }, also: 'save bookmark article link' },
  'loop/fill': { area: 'loop', title: 'Add the words of something that was only a link', with: { id: ID('find', 'thing'), text: '*its words' } },
  'loop/dropfind': { area: 'loop', title: 'Throw away something that was brought in', with: { id: ID('find', 'thing') }, word: GONE },
  'loop/look': { area: 'loop', begins: true, title: 'Have an agent look for ideas now', with: { aim: ['aim', 'the id of a goal'] }, word: AUTO },
  'loop/sort': { area: 'loop', begins: true, title: 'Have what was brought in read and sorted now', word: AUTO },
  'loop/remember': { area: 'loop', title: 'Save a finding to TensorBank, not confirmed', with: { id: ID('finding', 'look'), n: ['int', '*which finding, from 0'], seen: SEEN } },
  'loop/skip': { area: 'loop', title: 'Say that a finding is not worth keeping', with: { id: ID('finding', 'look'), n: ['int', '*which finding, from 0'], on: ['bool', 'false takes it back'], seen: SEEN }, word: (b, d) => ((f) => (b.on === false && f?.said && !byAgent(f.via) ? TAKES_BACK : null))((JSON.parse(row(d, 'SELECT findings FROM looks WHERE id = ?', b.id)?.findings ?? '[]') as any[])[Number(b.n)]) },
  'loop/place': { area: 'loop', title: 'Put something where it belongs: a test, a post or TensorBank', with: { what: '*find, finding or idea', id: ['placed', '*its id'], n: ['int', 'which finding'], go: '*test, post or save', aim: ['aim', 'the id of a goal'], aimRev: ['stamp', 'its rev'], seen: ['stamp', 'its seen'] }, word: (b, d) => (b.go === 'test' ? AUTO : b.what === 'idea' ? undoes('queued', 'later')(b, d) : null) },
  'loop/queue': { area: 'loop', title: 'Say yes to an idea: it is tested, or written', with: { id: ID('idea', 'idea'), seen: SEEN }, word: tries, also: 'approve' },
  'loop/unqueue': { area: 'loop', title: 'Take an idea out of the queue', with: { id: ID('idea', 'idea'), seen: SEEN }, word: undoes('queued') },
  'loop/order': { area: 'loop', title: 'Move an idea in the queue', with: { id: ID('idea', 'idea'), up: ['bool', '*true: earlier'] } },
  'loop/now': { area: 'loop', begins: true, title: 'Test what is in the queue now', with: { queue: ['stamp', '*queueSeen, from look loop'] }, word: AUTO },
  'loop/try': { area: 'loop', begins: true, title: 'Test one idea now', with: { id: ID('idea', 'idea'), machine: ['machine', 'machine id'], t3Project: ['place', 'project id'], about: 'what to watch for', seen: SEEN }, word: tries },
  'loop/again': { area: 'loop', begins: true, title: 'Test an idea once more', with: { id: ID('idea', 'idea'), machine: ['machine', 'machine id'], t3Project: ['place', 'project id'], seen: SEEN }, word: AUTO },
  'loop/keep': { area: 'loop', begins: true, title: 'Say yes to a tested idea: it is built', with: { id: ID('idea', 'idea'), note: 'what to mind', seen: SEEN } },
  'loop/later': { area: 'loop', title: 'Put an idea off', with: { id: ID('idea', 'idea'), seen: SEEN }, word: undoes('queued') },
  'loop/no': { area: 'loop', title: 'Say no to an idea', with: { id: ID('idea', 'idea'), why: 'in a few words', seen: SEEN }, word: undoes('queued', 'later') },
  'loop/back': { area: 'loop', title: 'Take back a no or a not now', with: { id: ID('idea', 'idea'), seen: SEEN }, word: undoes('no', 'later') },
  'loop/shipped': { area: 'loop', title: 'Say that an idea is out', with: { id: ID('idea', 'idea'), seen: SEEN } },
  'loop/stop': { area: 'loop', title: 'Stop something that is being built', with: { id: ID('idea', 'idea'), why: 'in a few words', seen: SEEN }, word: undoes('building') },
  'loop/link': { area: 'loop', title: 'Say which pull request belongs to an idea', with: { id: ID('idea', 'idea'), pr: ['value', '*its link or number'] }, word: (b, d) => (['You'].includes(row(d, 'SELECT pr_by FROM ideas WHERE id = ?', b.id)?.pr_by) ? TAKES_BACK : null) },
  'loop/tell': { area: 'loop', begins: true, title: 'Have a post written about what came out', with: { id: ID('idea', 'idea'), seen: SEEN } },
  'loop/picture': { area: 'loop', title: 'Make a picture of a number that moved', with: { id: ID('idea', 'idea') } },
  'loop/quiet': { area: 'loop', title: 'Say that nobody needs to be told', with: { id: ID('idea', 'idea') } },
  'loop/end': { area: 'loop', title: 'Say whether an idea was worth it', with: { id: ID('idea', 'idea'), worth: ['bool', '*true or false'], seen: SEEN }, word: (b, d) => ((i) => (i && i.worth !== null && !byAgent(i.via) ? TAKES_BACK : null))(row(d, 'SELECT worth, via FROM ideas WHERE id = ?', b.id)) },
  'loop/public': { area: 'loop', title: 'Show an idea on the public roadmap, or not', with: { id: ID('idea', 'idea'), on: ['bool', '*true or false'] }, word: (b) => (b.on === true ? PUBLIC : null) },
  'loop/heard': { area: 'loop', begins: true, title: 'Put a request into the Loop: tested first', with: { id: ID('heard', 'request'), ...PLACE }, word: AUTO },
  'loop/issue': { area: 'loop', begins: true, title: 'Put an issue into the Loop: tested first', with: { repo: ['repo', '*owner/name'], n: ['issue', '*its number'], ...PLACE }, word: AUTO },
  'packs/make': { area: 'loop', title: 'Begin feedback for an app you use', with: { app: '*the app', repo: 'owner/name' }, at: 'packs' },
  'packs/edit': { area: 'loop', title: 'Change the first and last words of feedback', with: { id: ID('pack', 'feedback'), app: '*the app', repo: 'owner/name', who: 'who it is for', intro: '*first line', ask: '*last line', rev: REV }, at: 'packs' },
  'packs/add': { area: 'loop', title: 'Add an idea to feedback', with: { id: ID('pack', 'feedback'), line: '*what bothers you', bug: ['bool', 'true: it is a fault'], rev: REV }, at: 'packs' },
  'packs/idea': { area: 'loop', title: 'Change one idea of feedback', with: { id: ID('pack', 'feedback'), idea: ID('packidea', 'idea'), line: '*one line', name: 'short name', title: 'title', title2: 'second line', refs: '#1234, #5678', beats: ['json', '*its scenes, as look shows them'], bug: ['bool', 'true or false'], rev: REV }, word: films, at: 'packs' },
  'packs/drop': { area: 'loop', title: 'Take an idea out of feedback', with: { id: ID('pack', 'feedback'), idea: ID('packidea', 'idea'), rev: REV }, word: GONE, at: 'packs' },
  'packs/look': { area: 'loop', title: 'Ask GitHub whether somebody said it already', with: { id: ID('pack', 'feedback'), idea: ID('packidea', 'idea'), words: ['json', '*what to look for. GitHub sees it'], rev: REV }, at: 'packs' },
  'packs/none': { area: 'loop', title: 'Say that nothing like it is there', with: { id: ID('pack', 'feedback'), idea: ID('packidea', 'idea'), on: ['bool', '*true or false'], rev: REV }, at: 'packs' },
  'packs/out': { area: 'loop', title: 'Say that feedback is posted, with its link', with: { id: ID('pack', 'feedback'), url: '*the link', rev: REV }, at: 'packs' },
  'packs/came': { area: 'loop', title: 'Say what came of an idea', with: { id: ID('pack', 'feedback'), idea: ID('packidea', 'idea'), came: '*what came of it', pr: ['int', 'pull request'], rev: REV }, at: 'packs' },
  'packs/bin': { area: 'loop', title: 'Throw feedback away', with: { id: ID('pack', 'feedback'), rev: REV }, word: GONE, at: 'packs' },

  'github/add': { area: 'github', title: 'Follow a repository', with: { repo: '*owner/name' } },
  'github/remove': { area: 'github', title: 'Stop following a repository', with: { id: ['repo', '*owner/name'] }, word: 'its numbers and what stands on the roadmap here would go' },
  'github/read': { area: 'github', title: 'Read a repository now', with: { id: ['repo', '*owner/name'] } },
  'github/seen': { area: 'github', title: 'Say that the news of a repository was seen', with: { id: ['repo', '*owner/name'] }, word: SAW },
  'github/lane': { area: 'github', title: 'Put an issue on the roadmap: now, next or later', with: { repo: ['repo', '*owner/name'], n: ['issue', '*its number'], lane: 'now, next, later or empty' }, at: 'roadmap' },

  'site/page': { area: 'site', title: 'Make a page from a picked draft. Nothing is public yet', with: { piece: ID('piece', 'draft'), rev: REV }, also: 'publish website article' },
  'site/edit': { area: 'site', title: 'Change the title, address or summary of a page', with: { id: ID('page', 'page'), title: 'title', slug: 'the end of its address', summary: 'the sentence under it', section: 'where', rev: REV } },
  'site/send': { area: 'site', begins: true, title: 'Put a page on its preview', with: { id: ID('page', 'page'), rev: REV }, word: 'it leaves this machine for GitHub', also: 'preview' },
  'site/publish': { area: 'site', begins: true, title: 'Publish a page that was looked at in its preview', with: { id: ID('page', 'page'), rev: REV }, word: PUBLIC, also: 'live put online' },
  'site/back': { area: 'site', begins: true, title: 'Take a page back from the website', with: { id: ID('page', 'page'), rev: REV }, word: PUBLIC, also: 'unpublish remove' },
  'site/drop': { area: 'site', title: 'Throw away a page that is not on the site', with: { id: ID('page', 'page'), rev: REV }, word: GONE },
  'site/collect': { area: 'site', title: 'Fetch what people wrote on the website now' },
  'site/disconnect': { area: 'site', title: 'Disconnect the website', word: 'its key would have to be typed in again' },

  'settings/set': { area: 'settings', title: 'Change settings', with: { patch: ['json', '*{name: value}, the names as look settings shows them'] }, word: (b) => settingWord(b.patch), also: 'switch look dark light mode theme name voice hour night hide show' },

  't3/connect': { area: 'doors', title: 'Connect T3 Code: gives a link the owner opens', with: { address: '*where T3 Code opens in the browser' }, also: 'sign in machine' },
  't3/memory': { area: 'doors', title: 'Give the agents in a T3 Code the memory, or take it out', with: { machine: ['machine', '*machine id'], on: ['bool', 'false takes it out'] }, also: 'mcp tensorbank' },
  't3/disconnect': { area: 'doors', title: 'Disconnect a T3 Code', with: { id: ['machine', '*machine id'] }, word: 'it signs this Square out there' },
  'connections/line': { area: 'doors', title: 'Make the one line that connects agents on another computer', with: { name: '*what that computer is called', allow: ['bool', 'true: lookups ask nobody'] }, word: DOOR, also: 'add agent claude code codex gemini opencode connect' },
  'connections/revoke': { area: 'doors', title: 'Remove an agent or a bot', with: { id: ID('connection', 'connection') }, word: GONE },
  'sessions/end': { area: 'doors', title: 'Sign a browser out', with: { id: ID('session', 'browser') }, word: 'it signs somebody out', also: 'device' },
  'copy/make': { area: 'doors', title: 'Make a backup now', also: 'backup copy save' },
  'updates/look': { area: 'doors', title: 'Look for a new version now' },
  'updates/install': { area: 'doors', begins: true, title: 'Install the version that is ready', with: { version: '*its number, from look updates' }, word: 'the app goes away for a moment and comes back as another version', also: 'update upgrade' },
  'updates/quiet': { area: 'doors', title: 'Mention this new version no more', with: { version: '*its number, from look updates', on: ['bool', 'true: agents may mention it again'] }, also: 'remind notice nag stop tell' },
  'updates/back': { area: 'doors', begins: true, title: 'Go back to an older version that is kept here', with: { version: '*the older version, from look updates', seen: ['stamp', '*seen, from look wayback'] }, word: 'the app goes away for a moment and comes back as an older version', also: 'rollback roll back downgrade undo update previous' },
  'report/make': { area: 'settings', title: 'Write a report about a problem with TensorSquare, for the owner to read and send', with: { what: '*what was done, what was expected, and what happened instead', steps: '*the shortest steps that show it, numbered, with made-up data', area: 'screens, memory, connecting, agents, install, docs or unsure', logs: 'the lines that matter of what was printed', title: 'a short title' }, also: 'bug issue problem broken wrong does not work error crash feedback github' },
  'setup/skip': { area: 'settings', title: 'Leave out one step of the setup', with: { step: '*its name, from look setup' }, at: 'make' },
  'setup/again': { area: 'settings', title: 'Show the steps of the setup again that were left out', at: 'make' },
};

/** What stays the owner's own, whatever is set, and why. Said to an agent that asks for it. */
export const ALONE: Record<string, string> = {
  'report/drop': 'The owner reads it and says what becomes of it.',
  'question/undo': 'It takes back an answer within four seconds, while the owner looks at it.',
  'rights/set': 'What agents may do is for the owner to say.',
  'rights/answer': 'This yes is the owner’s own press.',
  'rights/undo': 'The owner takes back what an agent did.',
  'copy/key': 'It is a key. Keys never go through a chat.',
  'github/key': 'It is a key. Keys never go through a chat.',
  'site/connect': 'It takes a key. Keys never go through a chat.',
  'site/mailkey': 'It gives out a key. Keys never go through a chat.',
  'connections/add': 'It gives out a token. Tokens never go through a chat. For agents on another computer there is connections/line.',
  't3/finish': 'It is the last step of a sign-in, in the owner’s browser.',
  'push/on': 'It is about the very device the owner holds.',
  'push/off': 'It is about the very device the owner holds.',
  'look/here': 'It says that the owner is looking.',
  'share/vouch': 'It says “I checked these numbers myself”.',
  'night/vouch': 'It says “I checked these numbers myself”.',
  'tests/vouch': 'It says “I checked these numbers myself”.',
  'share/keepvoice': 'It is about the owner’s own voice.',
  'night/keepvoice': 'It is about the owner’s own voice.',
  'five/answer': 'The five minutes are the owner’s own words, and drafts are made from them as such.',
  'five/words': 'It is about the owner’s own voice.',
  'five/unrecord': 'It is about the owner’s own voice.',
  'tests/loop': 'The browser cuts it out of a film on the owner’s own screen.',
};
/** The same for what the screens read. */
export const ALONE_READS: Record<string, string> = {
  pushkey: 'It is about the very device the owner holds.',
  report: 'What was taken out of it says what is private here. The owner reads it at #report.',
};
