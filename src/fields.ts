// What an agent sends with an action, turned into what it is, once, before anything reads it: a key without the space behind it, a yes that is a yes, an id of the kind that belongs there.
// Whether it is allowed, what the owner is shown and what is done all rest on these, so nobody can be shown one thing and have another one done.
// And the words for it: everything that matters, with the names of what the ids mean. Only an id the catalogue declares is looked up, and nothing is named that is only the owner's, or lies in a part they closed to agents.
import { EVERYWHERE, ONLY_ME, PROJECT_KEY } from './bank/bank.ts';
import { format } from './bank/text.ts';
import { type Act, ACTS, type Area, type Entry, kindOf, says, type Thing } from './catalog.ts';
import type { Row } from './core/db.ts';
import { str, UserError } from './core/util.ts';
import { repoName } from './square/github.ts';
import type { Parts } from './square/parts.ts';
import { along } from './square/scrub.ts';
import { HIDES } from './word.ts';

export type Body = Record<string, any>;
/** Checked fields, and the names of the things in them. `areas`: every part of the Square that something here comes from. */
export interface Asked { b: Body; named: Record<string, string>; areas: Set<Area> }
/** What it comes to, in words. `line`: for a chat. `full`: for the card in the Square, when that says more than the line can. Then a yes to the line is not a yes to it. */
export interface Told { line: string; full: string | null; areas: string }
/** As long as a line in a chat may be. */
const LINE = 900;

const NOT_HERE = 'Nothing with that id here.', STALE = 'It changed since you looked at it. Look at it again with square_look, then use what stands there now.';
/** Signs nobody sees, and controls. Two that some scripts and some pictures need stay. */
const clean = (s: string): string => s.replace(/\r\n?/g, '\n').replace(/[[\p{Cc}\p{Cf}\u{e0100}-\u{e01ef}]--[\n\t\u200c\u200d]]/gv, '');
const deep = (v: any): any => (typeof v === 'string' ? clean(v) : Array.isArray(v) ? v.map(deep) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)])) : v);
/** In quotes, whole. One full stop at the end says nothing. */
export const q = (s: unknown): string => `“${String(s ?? '').trim().replace(/(?<!\.)\.$/, '')}”`;
const begins = (s: unknown, n = 100): string => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n).trimEnd()}…` : t; };
/** A moment as the owner reads it, on their clock. */
const moment = (d: Parts, t: number): string => format('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: d.bank.zone() }).format(t);

// ---- what an id means ----
interface Found { name: string; /** The id as it is kept, where it can be written in several ways. */ id?: string; project?: string | null; /** Its version now. */ rev?: unknown }
/** `area`: the part it lies in. Null: every part needs it, such as a project in T3 Code. */
interface Ref { area: Area | null; find: (d: Parts, id: string, b: Body) => Found | null }
const by = (area: Area | null, sql: string, say: (r: Row, d: Parts) => string): Ref => ({ area, find: (d, id) => { const r = d.db.get(sql, id); return r ? { name: say(r, d), project: r.project, rev: r.rev } : null; } });
/** An agent can make one with the same name as another. Then the name alone would not say which one goes. */
const apart = (d: Parts, table: string, column: string, r: Row): string => (Number(d.db.get(`SELECT COUNT(*) n FROM ${table} WHERE ${column} = ?`, r[column])!.n) > 1 ? `, the one from ${r.created_at ? moment(d, r.created_at) : 'an unknown time'}` : '');
/** And it can give a project another name. Its key stands beside every name that does not come from it. */
const project = (d: Parts, key: string, name: string): string => {
  const flat = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ''), own = flat(key.replace(/~[0-9a-f]{6}$/, '').split('/').at(-1)!) === flat(name);
  return own && Number(d.db.get('SELECT COUNT(*) n FROM bank_projects WHERE lower(name) = lower(?)', name)!.n) === 1 ? name : `${name} (${key})`;
};
const kept = (f: Row): string => `${q(f.statement)}${f.exception ? `, except: ${f.exception}` : ''}`;
/** What a change in the memory did, whole. Its own summary is cut short. */
const changed = (d: Parts, c: Row): string => {
  const f = c.fact ? d.bank.fact(c.fact) : null, was = c.prev ? d.bank.fact(c.prev) : null;
  return !f ? q(c.summary) : c.kind === 'settle' ? `the one that settled ${kept(f)}${was ? ` in the place of ${kept(was)}` : ''}` : c.kind === 'retire' ? `the one that took ${kept(f)} out of force` : c.kind === 'suggest' ? `the proposal ${kept(f)}` : q(c.summary);
};
const REFS: Record<Thing, Ref> = {
  piece: { area: 'drafts', find: (d, id) => { if (!d.db.get('SELECT 1 x FROM pieces WHERE id = ?', id)) return null; const p = d.share.get(id), t = begins(p.body.text || p.body.headline || p.body.script); return { name: `${q(p.title)} (${/^[aeiou]/.test(p.kind) ? 'an' : 'a'} ${p.kind}${t ? ` that begins ${q(t)}` : ''})`, rev: p.rev }; } },
  episode: { area: 'shows', find: (d, id) => { if (!d.db.get('SELECT 1 x FROM episodes WHERE id = ?', id)) return null; const e = d.night.get(id); return { name: `${q(e.title)} (episode ${e.n})`, rev: e.rev }; } },
  test: by('shows', 'SELECT title, rev, created_at FROM model_tests WHERE id = ?', (r, d) => `${q(r.title)}${apart(d, 'model_tests', 'title', r)}`),
  page: { area: 'site', find: (d, id) => {
    const p = d.site.about(id), at = d.db.get('SELECT address FROM site')?.address;
    return p && { name: `${q(p.title)}, at the address “${p.slug}”${at ? ` on ${at}` : ''}${p.section ? `, under ${p.section}` : ''}, version ${p.rev}${p.onSite !== null && p.onSite !== p.rev ? ` (version ${p.onSite} is there now)` : ''}${p.stale ? '. Its draft in Share has other words by now' : ''}`, rev: p.rev };
  } },
  idea: by('loop', 'SELECT title, created_at FROM ideas WHERE id = ?', (r, d) => `${q(r.title)}${apart(d, 'ideas', 'title', r)}`),
  aim: by('loop', 'SELECT title, rev FROM aims WHERE id = ?', (r) => q(r.title)),
  find: by('loop', 'SELECT text, url FROM finds WHERE id = ?', (r) => q(r.text || r.url)),
  finding: { area: 'loop', find: (d, id, b) => { const l = d.db.get('SELECT findings FROM looks WHERE id = ?', id), f = l && (JSON.parse(l.findings) as Row[])[Number(b.n)]; return f && !f.gone ? { name: q(f.says) } : null; } },
  placed: { area: 'loop', find: (d, id, b) => (['find', 'finding', 'idea'].includes(b.what) ? REFS[b.what as 'find'].find(d, id, b) : null) },
  move: by('loop', 'SELECT words, project FROM moves WHERE id = ?', (r) => q(r.words)),
  pack: by('loop', 'SELECT app, rev, created_at FROM packs WHERE id = ?', (r, d) => `${q(r.app)}${apart(d, 'packs', 'app', r)}`),
  packidea: { area: 'loop', find: (d, id, b) => { const p = d.db.get('SELECT ideas FROM packs WHERE id = ?', String(b.id ?? '')), i = p && (JSON.parse(p.ideas) as Row[]).find((x) => x.id === id); return i ? { name: q(i.line || i.title) } : null; } },
  heard: by('people', 'SELECT text, handle FROM heard WHERE id = ?', (r) => `${q(r.text)}${r.handle ? ` from @${r.handle}` : ''}`),
  visit: by('people', 'SELECT address FROM visits WHERE id = ?', (r) => `the visit to ${r.address}`),
  block: by('people', 'SELECT handle, why FROM blocks WHERE id = ?', (r) => `@${r.handle}, for ${q(r.why)}`),
  call: by('numbers', 'SELECT what, created_at FROM calls WHERE id = ?', (r, d) => `${q(r.what)}${apart(d, 'calls', 'what', r)}`),
  five: by('tasks', 'SELECT text, project FROM five WHERE id = ?', (r) => q(r.text)),
  question: { area: 'tasks', find: (d, id) => { const r = d.db.get('SELECT q.asked, t.title FROM questions q LEFT JOIN tasks t ON t.machine = q.machine AND t.thread_id = q.thread_id WHERE q.id = ?', id); return r ? { name: `${(JSON.parse(r.asked) as Row[]).map((x) => q(x.question)).join(' and ')}${r.title ? ` in the task ${q(r.title)}` : ''}` } : null; } },
  wish: by('tasks', 'SELECT text FROM wishes WHERE id = ?', (r) => q(r.text)),
  // It has no row of its own. Its name says what it is about.
  notice: { area: null, find: (_, id) => ({ name: q(id) }) },
  machine: by(null, 'SELECT label FROM machines WHERE id = ?', (r) => q(r.label)),
  // T3 Code may know one that was not seen here yet.
  thread: { area: 'tasks', find: (d, id, b) => { const r = d.db.get('SELECT title, created_at FROM tasks WHERE thread_id = ? AND machine = COALESCE(?, machine)', id, b.machine ?? null); return { name: r ? `${q(r.title)}${apart(d, 'tasks', 'title', r)}` : q(id) }; } },
  place: { area: null, find: (d, id, b) => { const p = d.hub.t3Projects().find((x) => x.id === id && (!b.machine || x.machine === b.machine)); return p ? { name: q(p.title) } : null; } },
  project: { area: 'memory', find: (d, id) => { const key = id.toLowerCase(); return key === ONLY_ME ? { name: '', project: ONLY_ME } : key === EVERYWHERE ? { name: 'every project', id: key } : PROJECT_KEY.test(key) ? ((r) => (r ? { name: project(d, key, String(r.name)), id: key } : null))(d.db.get('SELECT name FROM bank_projects WHERE key = ?', key)) : null; } },
  fact: by('memory', 'SELECT * FROM bank_facts WHERE id = ?', kept),
  words: by('memory', 'SELECT text, project FROM bank_evidence WHERE id = ?', (r) => q(r.text)),
  memory: { area: 'memory', find: (d, id, b) => REFS.fact.find(d, id, b) ?? REFS.words.find(d, id, b) },
  change: { area: 'memory', find: (d, id) => { const c = d.db.get('SELECT * FROM bank_changes WHERE id = ?', id); return c ? { name: changed(d, c), project: c.project ?? (c.fact ? d.bank.fact(c.fact)?.project : null) } : null; } },
  repo: { area: 'github', find: (d, id) => { let key = ''; try { key = repoName(id); } catch { return null; } return d.db.get('SELECT 1 x FROM repos WHERE id = ?', key) ? { name: key, id: key } : null; } },
  issue: { area: 'github', find: (d, id, b) => { const r = d.db.get('SELECT title FROM gh_items WHERE repo = ? AND n = ?', String(b.repo ?? ''), Number(id)); return r ? { name: `${id}, ${q(r.title)}` } : null; } },
  connection: by('doors', 'SELECT name, kind, projects FROM connections WHERE id = ? AND revoked IS NULL', (r) => `${q(r.name)} (${r.kind === 'bot' ? 'a bot' : 'an agent'})`),
  session: by('doors', 'SELECT name, last_at FROM sessions WHERE substr(hash, 1, 12) = ?', (r) => q(r.name)),
};
export const isThing = (k: string): k is Thing => Object.hasOwn(REFS, k);

// ---- the fields ----
const EMPTY = (v: unknown) => v === undefined || v === null || v === '';
const number = (v: unknown, k: string): number => {
  const n = typeof v === 'string' && /^\s*[-+]?\d+(?:\.\d+)?\s*$/.test(v) ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new UserError(`“${k}” is a number.`);
  return n;
};
/** One value as what it is. Undefined: it says nothing. */
function value(k: string, kind: string, v: unknown): unknown {
  switch (kind) {
    case 'text': if (typeof v === 'number' && Number.isFinite(v)) return String(v); if (v !== null && typeof v !== 'string') throw new UserError(`“${k}” is text.`); return v === null ? '' : clean(v).trim();
    case 'bool': if (v !== null && typeof v !== 'boolean') throw new UserError(`“${k}” is true or false, and nothing else. A text such as "false" is neither.`); return v ?? undefined;
    case 'time': { if (EMPTY(v)) return null; const n = number(v, k); if (n < 0 || n > 8.64e15) throw new UserError(`“${k}” is a moment, in milliseconds.`); return n; }
    case 'num': return EMPTY(v) ? undefined : number(v, k);
    case 'int': case 'issue': { if (EMPTY(v)) return undefined; const n = number(v, k); if (!Number.isInteger(n)) throw new UserError(`“${k}” is a whole number.`); return n; }
    case 'json': return deep(v);
    case 'stamp': case 'value': if (EMPTY(v)) return undefined; if (typeof v === 'number' && Number.isFinite(v)) return v; if (typeof v !== 'string') throw new UserError(`“${k}” is a number or text.`); return clean(v).trim();
    default: return EMPTY(v) ? undefined : str(v, k, 200);
  }
}
/** Only fields that are there, all that are needed, and each as what it is. `open`: may this caller know what lies in that part? What they may not know is not there for them, and they hear no more than that. */
export function read(d: Parts, name: string, e: Entry, given: unknown, open: (a: Area) => boolean): Asked {
  if (given !== undefined && given !== null && (typeof given !== 'object' || Array.isArray(given))) throw new UserError('"with" holds the fields by name.');
  const f = e.with ?? {}, takes = Object.entries(f).map(([k, v]) => `${k}: ${says(v)}`).join('; ') || 'no fields', raw = Object.entries(given ?? {}), b: Body = {}, named: Record<string, string> = {}, areas = new Set<Area>([e.area]);
  for (const [k] of raw) if (!Object.hasOwn(f, k)) throw new UserError(`“${name}” has no field “${k.slice(0, 40)}”. It takes (* needed): ${takes}.`);
  for (const [k, x] of Object.entries(f)) { const g = Object.hasOwn(given ?? {}, k) ? (given as Body)[k] : undefined, v = g === undefined ? undefined : value(k, kindOf(x), g); if (v !== undefined) b[k] = v; }
  const lack = Object.entries(f).filter(([k, x]) => says(x).startsWith('*') && EMPTY(b[k])).map(([k]) => k);
  if (lack.length) throw new UserError(`“${name}” needs ${lack.join(', ')}. It takes (* needed): ${takes}.`);
  let rev: unknown;
  for (const [k, x] of Object.entries(f)) {
    const kind = kindOf(x);
    if (!isThing(kind) || b[k] === undefined) continue;
    const { area, find } = REFS[kind], r = area === null || area === e.area || open(area) ? find(d, String(b[k]), b) : null;
    if (!r || r.project === ONLY_ME) throw new UserError(NOT_HERE, 404);
    if (r.id !== undefined) b[k] = r.id;
    if (area) areas.add(area);
    named[k] = r.name;
    if (k === 'id' || k === 'piece') rev = r.rev;
  }
  // The version it is about has to be the one that is there. Nobody is asked about words that are gone.
  if (b.rev !== undefined && rev !== undefined) {
    if (typeof rev === 'number' && /^\d+$/.test(String(b.rev))) b.rev = Number(b.rev);
    if (b.rev !== rev) throw new UserError(STALE, 409);
  }
  fill(d, name, b);
  return { b, named, areas };
}
/** What would stay as it is because nobody says it is said here: it is a part of what happens. And what has a shape of its own is brought into it. */
function fill(d: Parts, name: string, b: Body): void {
  if (name === 'bank/settle') {
    b.kind ||= 'decision';
    if (b.replaces === undefined) delete b.replaces;
    const { base, value } = d.bank.replacing(b as Parameters<typeof d.bank.replacing>[0]);
    b.value = value;
    for (const k of ['exception', 'due'] as const) b[k] = b[k] === undefined ? base?.[k] ?? null : b[k] === '' ? null : b[k];
  } else if (name === 'loop/aim' && b.id) {
    const had = d.db.get('SELECT auto, open FROM aims WHERE id = ?', b.id)!;
    for (const k of ['auto', 'open']) b[k] ??= !!had[k];
  } else if (name === 'question/answer') b.answers = d.hub.answersTo(b.id, b.answers).clean;
  else if (name === 'settings/set') {
    if (!b.patch || typeof b.patch !== 'object' || Array.isArray(b.patch)) throw new UserError('“patch” holds the settings by name.');
    b.patch = d.settings.check(b.patch);
  }
}

// ---- the words ----
/** These speak for themselves. A number or a switch needs its name. */
const BARE = new Set(['id', 'text', 'q', 'message', 'url', 'about', 'repo', 'title', 'what', 'name', 'app', 'line']);
/** `more`: what had to be waited for, such as what goes on the way back to an older version. */
export function tell(d: Parts, name: string, { b, named, areas }: Asked, open: (a: Area) => boolean, more = ''): Told {
  const a = ACTS[name]!, bits: [string, Area?][] = [], say = (t: string, area?: Area) => void bits.push([t, area]);
  const show = (v: unknown): string => (typeof v === 'string' ? q(v) : typeof v === 'boolean' ? (v ? 'yes' : 'no') : Array.isArray(v) ? v.map(show).join(', ') : v && typeof v === 'object' ? Object.entries(v).map(([k, x]) => `${k} ${show(x)}`).join(', ') : String(v));
  const fields = (skip: string[] = []) => Object.entries(a.with ?? {}).filter(([k, x]) => kindOf(x) !== 'stamp' && !skip.includes(k) && !EMPTY(b[k])).map(([k, x]) => {
    const t = named[k] ?? (kindOf(x) === 'time' ? moment(d, b[k]) : show(b[k]));
    return BARE.has(k) ? t : `${k} ${t}`;
  });
  switch (name) {
    // The ones the owner reads most, in the order a person would say them.
    case 'bank/settle': {
      const { closes, accepts } = d.bank.replacing(b as Parameters<typeof d.bank.replacing>[0]);
      say(`Settle a ${b.kind} ${b.project === EVERYWHERE ? 'for every project' : `in ${named.project}`}: ${q(b.statement)}. About: ${b.subject}${b.value ? `. Value: ${b.value}` : ''}${b.exception ? `. Except: ${b.exception}` : ''}${b.because ? `. Because: ${b.because}` : ''}${b.due ? `. Due: ${moment(d, b.due)}` : ''}`);
      // The other ways to ask an agent wrote beside its proposal come along. They steer which questions lead here.
      const ways = accepts ? d.bank.asksOf(accepts.id).asks : [];
      if (accepts) say(`. It accepts what ${accepts.by} proposed: ${kept(accepts)}${ways.length ? `. Found also by: ${ways.map(q).join(', ')}` : ''}`);
      for (const f of closes) say(`. It replaces: ${kept(f)}${f.due ? `, due ${moment(d, f.due)}` : ''}`);
      break;
    }
    case 'question/answer': {
      const { asked } = d.hub.answersTo(b.id, b.answers), t = d.db.get('SELECT t.title, t.created_at FROM questions q JOIN tasks t ON t.machine = q.machine AND t.thread_id = q.thread_id WHERE q.id = ?', b.id);
      say(`Answer the agent that waits${t ? ` in ${q(t.title)}${apart(d, 'tasks', 'title', t)}` : ''}. ${asked.map((x) => `${q(x.question)}: ${[b.answers[x.id]].flat().map(q).join(' and ')}`).join('. ')}`);
      break;
    }
    case 'settings/set': {
      const now = d.settings.all() as Body, set = (v: unknown) => (typeof v === 'boolean' ? (v ? 'on' : 'off') : show(v));
      say(`Change settings: ${Object.entries(b.patch).map(([k, v]) => `${k} ${set(v)}${typeof v === 'string' && now[k] && now[k] !== v ? `, in the place of ${set(now[k])}` : ''}`).join(', ')}`);
      break;
    }
    case 'bank/project': {
      // One action, three quite different things. The owner reads the one that is meant.
      const does = [b.name && `give it the name ${q(b.name)}`, b.shareable !== undefined && (b.shareable ? 'open it, so drafts for posts may be made from its work' : 'close it to drafts'), b.savingPaused !== undefined && (b.savingPaused ? 'save nothing from it for now' : 'save from it again')].filter(Boolean);
      say(`Project ${named.key}: ${does.join(', and ') || 'change nothing'}`);
      break;
    }
    case 'bank/link': say(`${b.on ? 'Let these two projects read each other’s memory' : 'Keep the memories of these two projects apart'}: ${named.a} and ${named.b}`); break;
    case 'bank/forget': {
      const w = along(d.db, d.bank, b.evidence ? { evidenceId: b.evidence } : { factId: b.fact }, false), rest = [w.posted && `the sources of ${w.posted} posted`, w.recordings && `${w.recordings} recordings`, ...w.other, w.copies && `${w.copies} copies of the words`].filter(Boolean);
      say(`${a.title}: ${named.evidence ?? named.fact}${rest.length ? `. With it go: ${rest.join(', ')}` : ''}`);
      if (w.drafts.length) say(`. These drafts go too: ${w.drafts.map(q).join(', ')}`, 'drafts');
      break;
    }
    case 'bank/unmiss': case 'hear/back': {
      const ids = (Array.isArray(b.ids ?? b.were) ? b.ids ?? b.were : []).map((x: unknown) => String(Array.isArray(x) ? x[0] : x)), sql = name === 'bank/unmiss' ? 'SELECT text FROM bank_gaps WHERE id = ?' : 'SELECT text FROM heard WHERE id = ?';
      say(`${a.title}: ${ids.map((x: string) => q(d.db.get(sql, x)?.text ?? x)).join(', ')}`);
      break;
    }
    // Its words are kept nowhere, so they do not stand in the list of what agents did either.
    case 'report/make': say(a.title); break;
    default: {
      const about = more ? [`${named.version ?? q(b.version)}. What goes: ${more}`] : started(d, name, b, named);
      if (!about) { const l = fields(); say(`${a.title}${l.length ? `: ${l.join(', ')}` : ''}`); break; }
      say(`${a.title}: `);
      about.forEach((x) => (typeof x === 'string' ? say(x) : say(...x)));
      const l = fields(['id', 'what', 'go', 'aim', 'n', 'machine', 't3Project', 'about', 'repo', 'version', 'idea']);
      if (l.length) say(`. ${l.join(', ')}`);
    }
  }
  const text = (l: [string, Area?][]) => d.bank.redact(l.map(([t]) => t).join('')).text.trim(), flat = (s: string) => s.replace(/\s+/g, ' '), whole = text(bits), mine = bits.filter(([, x]) => !x || areas.has(x) || open(x)), line = flat(text(mine));
  for (const [, x] of mine) if (x) areas.add(x);
  const all = mine.length === bits.length && line.length <= LINE && !HIDES.test(line);
  return { line: all ? line : `${line.length > 400 ? `${line.slice(0, 400).trimEnd()}…` : line}`, full: all ? null : whole, areas: [...areas].sort().join(' ') };
}
/** What starts something says what will be started, because that stands elsewhere and not in the fields. */
function started(d: Parts, name: string, b: Body, named: Record<string, string>): (string | [string, Area])[] | null {
  const one = (sql: string, ...v: unknown[]) => d.db.get(sql, ...v.map((x) => String(x ?? '')));
  const place = (m: unknown, p: unknown): string => { const at = d.hub.t3Projects().find((x) => x.machine === m && x.id === p); return at ? `, in ${at.title}` : ''; };
  const idea = (iid: unknown): (string | [string, Area])[] => {
    const i = one('SELECT title, what, on_machine, on_project, created_at FROM ideas WHERE id = ?', iid)!, near = d.loop.one(iid).before as { text: string; more?: string[] } | null;
    return [`${q(i.title)}${apart(d, 'ideas', 'title', i)}${place(b.machine ?? i.on_machine, b.t3Project ?? i.on_project)}. ${q(i.what)}${b.about ? `. About ${q(b.about)}` : ''}`, ...(near ? [[`. It comes near something settled: ${[near.text, ...(near.more ?? [])].join(' ')}`, 'memory'] as [string, Area]] : [])];
  };
  switch (name) {
    case 'tests/start': case 'tests/resume': case 'tests/again': {
      const t = one('SELECT prompt, minutes, machine, t3_project, runs FROM model_tests WHERE id = ?', b.id)!;
      return [`${named.id}${place(t.machine, t.t3_project)}, with ${(JSON.parse(t.runs) as Row[]).map((r) => r.name).sort().join(' and ') || 'no model yet'}, ${t.minutes} minutes each. What the models are told: ${q(t.prompt)}`];
    }
    case 'loop/queue': case 'loop/try': case 'loop/again': case 'loop/keep': return idea(b.id);
    case 'loop/place': return b.what === 'idea' ? [...idea(b.id), `. It becomes a ${b.go === 'save' ? 'line in TensorBank' : b.go}${named.aim ? ` for the goal ${named.aim}` : ''}`] : [`${named.id}. It becomes a ${b.go === 'save' ? 'line in TensorBank' : b.go}${named.aim ? ` for the goal ${named.aim}` : ''}`];
    case 'loop/now': { const l = d.loop.list(1, 1, 1), t = l.next as string[]; return t.length ? t.flatMap((x, n) => [...(n ? [' And '] : []), ...idea(x)]) : null; }
    case 'loop/look': { const g = b.aim ? one('SELECT title, look FROM aims WHERE id = ?', b.aim) : null; return [g ? `for the goal ${q(g.title)}${g.look ? `. What to look for: ${q(g.look)}` : ''}` : 'for the goal whose turn it is']; }
    case 'loop/issue': return [`issue ${named.n} of ${b.repo}${place(b.machine, b.t3Project)}`];
    case 'loop/heard': return [`${named.id}${place(b.machine, b.t3Project)}`];
    case 'loop/active': { const g = one('SELECT auto, open FROM aims WHERE id = ?', b.id)!; return [`${named.id}, ${b.on ? 'awake' : 'at rest'}${b.on && g.auto ? '. It tests by itself, without asking' : ''}${b.on && g.open ? '. Bots may see it' : ''}`]; }
    case 'packs/drop': return [`${named.idea}, from the feedback for ${named.id}`];
    case 'stranger/visit': { const s = d.settings.all(); return s.strangerAddress ? [`${s.strangerAddress}${s.strangerGoal ? `, to ${q(s.strangerGoal)}` : ''}`] : null; }
    case 'site/send': return [`${named.id}`];
    case 'site/back': { const p = d.site.about(b.id); return [`${named.id}${p?.onSite == null ? '' : '. The site gets back what was there before that version, or nothing'}`]; }
    default: return null;
  }
}
