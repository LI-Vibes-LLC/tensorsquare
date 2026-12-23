// What the Square and the website say to each other, and the check of it. Both sides use this one file, so they cannot drift apart.
// No imports: it runs in Node (the Square, the site's build) and on Cloudflare (the mailbox).

/** What can stand in "kind" of a published file. The names (reveals.json) and what the mailbox speaks have no kind. */
export const KINDS = ['test', 'board', 'episode', 'page'] as const;
export type Kind = (typeof KINDS)[number];
/** Which folder a kind lies in, under src/data/square. The board is the one file board.json. */
export const FOLDERS = { test: 'tests', episode: 'episodes', page: 'pages' } as const;
export const STATES = ['open', 'revealed', 'closed'] as const;
export const SECTIONS = ['news', 'notes', 'tests'] as const;
/** What a vote may say: about a test, and about an episode. */
export const TEST_CHOICES = ['A', 'B', 'tie'] as const;
export const EPISODE_CHOICES = ['a', 'b'] as const;

interface Common { v: 1; id: string; slug: string; rev: number; title: string; published: string }
export type Media =
  | { type: 'youtube'; id: string; alt: string }
  | { type: 'image'; src: string; alt: string }
  | { type: 'link'; url: string; alt: string }
  | { type: 'text'; text: string; alt: string };
/** `still`: one picture that stands for it. `loop`: a short film without sound that plays by itself, never without a `still` for those who want no motion. */
export interface Entry { letter: 'A' | 'B'; minutes: number; outputTokens: number | null; summary: string; wrong: string[]; media: Media[]; still?: string; loop?: string }
/** A loop is a file on the site, so it is small and short: 2 MB and 15 seconds at most. */
export const LOOP = { bytes: 2_000_000, secs: 15 };
export interface TestVotes { A: number; B: number; tie: number }
export interface EpisodeVotes { a: number; b: number }
/** tests/<slug>.json. Two entries are a blind test, one is a showcase with its name in `by`. */
export interface Test extends Common {
  kind: 'test';
  question: string;
  state: (typeof STATES)[number];
  asked?: { name: string; url?: string | null } | null;
  prompt: string;
  files: { name: string; src: string }[];
  rules: string[];
  notes: string[];
  media?: Media[];
  entries: Entry[];
  by?: string;
  votes?: TestVotes | null;
}
/** reveals.json: which name stands behind which letter, for each test. Never to a browser while the test is open. */
export type Names = { A: string; B: string };
export type Reveals = { v: 1 } & { [test: string]: Names | 1 };
export interface Call { id: string; what: string; closes: string; market: { slug: string; url: string } | null; guesses: { who: string; day: string; because: string; locked: string }[] }
export interface Settled { id: string; what: string; day: string; guesses: { who: string; day: string; off: number }[] }
/** board.json: Beat the Market. */
export interface Board extends Common { kind: 'board'; open: Call[]; done: Settled[]; scores: { who: string; n: number; off: number }[] }
/** episodes/<slug>.json: one episode of the Night Shift. With a winner the vote is over. */
export interface Episode extends Common { kind: 'episode'; n: number; summary: string; media: Media[]; vote: { a: string; b: string } | null; winner?: 'a' | 'b' | null }
/** pages/<slug>.json: a page of words. */
export interface Page extends Common { kind: 'page'; summary: string; markdown: string; media: Media[]; section: (typeof SECTIONS)[number] }
export type Published = Test | Board | Episode | Page;

/** The picture for the top of the page. `blocks`: 0 dark, 1 done, 2 under way, 3 waits for somebody. */
export interface Live { v: 1; at: string; working: number; waiting: number; done: number; blocks: string }
export interface NoLive { v: 1; at: null }
/** One message. `seq` only ever goes up, and may leave numbers out. */
export interface Letter { seq: number; key: string; kind: 'message' | 'idea'; at: string; body: Record<string, string> }
export type Votes = ({ id: string } & TestVotes) | ({ id: string } & EpisodeVotes);
/** Why a vote does not count. The last three are not about the vote: asked too early, no mailbox yet, the wrong way to ask. */
export type VoteCode = 'unknown' | 'closed' | 'showcase' | 'choice' | 'voter' | 'busy' | 'forbidden' | 'open' | 'not_connected' | 'method';
/** The answer of POST and GET /api/vote. No names for an episode. */
export type VoteAnswer = { ok: true; names?: Names; votes: TestVotes | EpisodeVotes } | { ok: false; code: VoteCode };
/** The answer of GET /api/square/mail. `signups` is null when the site could not count them, never a wrong zero. */
export interface Mail { v: 1; mail: Letter[]; votes: Votes[]; signups: number | null; more: boolean }
/** The cut a loop should have, in pixels: what stands behind each letter may have its own shape on the site. */
export type Cuts = { A?: { w: number; h: number }; B?: { w: number; h: number } };
/** /square.json: what the site really shows. `loops`: the cut it wants for a loop, if it wants one. */
export interface SquareJson { v: 1; commit: string; items: { id: string; rev: number; url?: string }[]; loops?: Cuts }
/** Something published: what stands in its file. */
export type Item = Test | Board | Episode | Page;
/** An address on this very site: "/tests/wedding-film/". */
const HERE = /^\/(?![/\\])[^\s"<>\\]{0,300}$/;

/** A date as both sides write it: UTC, whole seconds. */
export const stamp = (d: Date) => `${d.toISOString().slice(0, 19)}Z`;
/** The name Cloudflare Pages gives the preview of a branch: <alias>.<project>.pages.dev. Long branches can share one, so read `commit` in /square.json. */
export const alias = (branch: string) => branch.toLowerCase().replace(/[^a-z0-9]/g, '-').slice(0, 28).replace(/^-+|-+$/g, '');

class Wrong extends Error {}
type Obj = Record<string, unknown>;
const wrong = (field: string, why: string): never => { throw new Wrong(`${field} ${why}`); };
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function obj(v: unknown, field: string): Obj {
  return v === undefined ? wrong(field, 'is missing.') : isObj(v) ? v : wrong(field, 'must be a group of fields.');
}
function list(v: unknown, field: string): unknown[] {
  return v === undefined ? wrong(field, 'is missing.') : Array.isArray(v) ? v : wrong(field, 'must be a list.');
}
function text(v: unknown, field: string): string {
  if (v === undefined || v === null) return wrong(field, 'is missing.');
  if (typeof v !== 'string') return wrong(field, 'must be text.');
  return v.trim() ? v : wrong(field, 'is empty.');
}
const texts = (v: unknown, field: string) => list(v, field).forEach((t, i) => text(t, `${field}[${i}]`));
function count(v: unknown, field: string, min = 0): number {
  if (v === undefined) return wrong(field, 'is missing.');
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= min ? v : wrong(field, `must be a whole number from ${min} up.`);
}
function amount(v: unknown, field: string): number {
  if (v === undefined) return wrong(field, 'is missing.');
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : wrong(field, 'must be a number from 0 up.');
}
function oneOf(v: unknown, field: string, choices: readonly string[]): string {
  if (v === undefined) return wrong(field, 'is missing.');
  return typeof v === 'string' && choices.includes(v) ? v : wrong(field, `must be one of: ${choices.join(', ')}.`);
}
/** A day that is in the calendar. 2027-02-30 only looks like one. */
function day(v: unknown, field: string): number {
  const t = text(v, field), ms = /^\d{4}-\d\d-\d\d$/.test(t) ? Date.parse(`${t}T00:00:00Z`) : NaN;
  return !Number.isNaN(ms) && new Date(ms).toISOString().startsWith(t) ? ms : wrong(field, 'must be a real day, like 2026-12-29.');
}
function time(v: unknown, field: string): void {
  const t = text(v, field), ms = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(t) ? Date.parse(t) : NaN;
  if (Number.isNaN(ms) || stamp(new Date(ms)) !== t) wrong(field, 'must be a real time in UTC, like 2026-12-29T15:00:00Z.');
}
function id(v: unknown, field: string): string {
  const t = text(v, field);
  return /^[A-Za-z0-9_-]{2,80}$/.test(t) ? t : wrong(field, 'may hold letters, digits, "_" and "-" only, 2 to 80 of them.');
}
function link(v: unknown, field: string): URL {
  const t = text(v, field);
  if (/^https:\/\/[^\s"<>\\]+$/i.test(t) && URL.canParse(t)) {
    const u = new URL(t);
    if (!u.username && !u.password) return u;
  }
  return wrong(field, 'must be a link that starts with https://.');
}

const PICTURES = /\.(png|jpe?g|webp|gif|avif)$/i;
const FILMS = /\.(mp4|m4v|mov|webm|mkv|avi)$/i;
// On the site's own address one of these is a page that runs, not a download.
const RUNS = /\.(html?|xhtml|xht|svgz?|xml|m?js|css|php)$/i;
/** A file of this one thing: under /square/<slug>/, with a plain name, and nothing that climbs out of the folder. */
function source(v: unknown, field: string, slug: string): string {
  const t = text(v, field), home = `/square/${slug}/`;
  if (!t.startsWith(home)) wrong(field, `must start with "${home}".`);
  return /^[A-Za-z0-9][\w.-]*(\/[A-Za-z0-9][\w.-]*)*$/.test(t.slice(home.length)) && !t.includes('..') ? t : wrong(field, 'must be a plain file name: letters, digits, ".", "_" and "-".');
}
const picture = (v: unknown, field: string, slug: string) => { if (!PICTURES.test(source(v, field, slug))) wrong(field, 'must be a picture (png, jpg, webp, gif or avif). A film is a link to YouTube or X.'); };

function media(v: unknown, field: string, slug: string): void {
  list(v, field).forEach((x, i) => {
    const at = `${field}[${i}]`, m = obj(x, at);
    const type = oneOf(m.type, `${at}.type`, ['youtube', 'image', 'link', 'text']);
    if (type === 'youtube' && !/^[\w-]{11}$/.test(text(m.id, `${at}.id`))) wrong(`${at}.id`, 'must be the 11 letters and digits of one YouTube film.');
    if (type === 'image') picture(m.src, `${at}.src`, slug);
    if (type === 'link') link(m.url, `${at}.url`);
    if (type === 'text') text(m.text, `${at}.text`);
    text(m.alt, `${at}.alt`);
  });
}

/** Refuses anything that could be a tag, in code too: what one renderer takes for code, another takes for HTML. */
function markdown(v: unknown, field: string, slug: string): void {
  const t = text(v, field), tag = /<[a-z/!?][^\s>]{0,20}/i.exec(t);
  if (tag) wrong(field, `holds HTML ("${tag[0]}"). Write it in Markdown, and links as [words](https://...).`);
  for (const m of t.matchAll(/!\[[^\]]*\](?:\(\s*([^\s)]*))?/g)) {
    if (!m[1]) wrong(field, `holds a picture without its address. Write it as ![words](/square/${slug}/name.png).`);
    picture(m[1], `${field}: a picture in it`, slug);
  }
  for (const m of [...t.matchAll(/\]\(\s*([^\s)]*)/g), ...t.matchAll(/^[ >\t]*\[(?!\^)[^\]]+\]:\s*(\S+)/gm)]) {
    const to = m[1] ?? '';
    if (!/^(#|\/(?![/\\]))/.test(to)) link(to || undefined, `${field}: a link in it`);
  }
}

/** The name on the board is a name for strangers. "You" would be the reader. */
function who(v: unknown, field: string): void {
  if (text(v, field).trim().toLowerCase() === 'you') wrong(field, 'must be a name, not "You".');
}

function test(t: Obj, slug: string): void {
  text(t.question, 'question');
  const state = oneOf(t.state, 'state', STATES);
  if (t.asked !== undefined && t.asked !== null) {
    const a = obj(t.asked, 'asked');
    text(a.name, 'asked.name');
    if (a.url !== undefined && a.url !== null) link(a.url, 'asked.url');
  }
  text(t.prompt, 'prompt');
  list(t.files, 'files').forEach((x, i) => {
    const at = `files[${i}]`, f = obj(x, at);
    text(f.name, `${at}.name`);
    const src = source(f.src, `${at}.src`, slug);
    if (RUNS.test(src)) wrong(`${at}.src`, 'must not be a web page or a script. Put it in a zip.');
    if (FILMS.test(src)) wrong(`${at}.src`, 'must not be a film. A film is a link to YouTube or X.');
  });
  texts(t.rules, 'rules');
  texts(t.notes, 'notes');
  if (t.media !== undefined) media(t.media, 'media', slug);
  const entries = list(t.entries, 'entries');
  if (entries.length !== 1 && entries.length !== 2) wrong('entries', 'must hold two, or one for a showcase.');
  entries.forEach((x, i) => {
    const at = `entries[${i}]`, e = obj(x, at);
    if (e.letter !== 'AB'[i]) wrong(`${at}.letter`, `must be "${'AB'[i]}".`);
    amount(e.minutes, `${at}.minutes`);
    if (e.outputTokens !== null) count(e.outputTokens, `${at}.outputTokens`);
    text(e.summary, `${at}.summary`);
    texts(e.wrong, `${at}.wrong`);
    media(e.media, `${at}.media`, slug);
    if (e.still !== undefined) picture(e.still, `${at}.still`, slug);
    if (e.loop !== undefined) {
      if (!/\.mp4$/.test(source(e.loop, `${at}.loop`, slug))) wrong(`${at}.loop`, 'must be an .mp4.');
      if (e.still === undefined) wrong(`${at}.still`, 'is missing. A loop needs a picture for people who want no motion.');
    }
  });
  if (entries.length === 1) text(t.by, 'by');
  else if (state === 'closed') tally(t.votes, 'votes', TEST_CHOICES);
  else if (state === 'open' && t.votes !== undefined && t.votes !== null) wrong('votes', 'must not be there while the test is open.');
}
function tally(v: unknown, field: string, choices: readonly string[]): void {
  const o = obj(v, field);
  for (const c of choices) count(o[c], `${field}.${c}`);
}

function board(b: Obj): void {
  const seen = new Set<string>();
  const call = (x: unknown, at: string) => {
    const c = obj(x, at), key = id(c.id, `${at}.id`);
    if (seen.has(key)) wrong(`${at}.id`, `"${key}" is there twice.`);
    seen.add(key);
    text(c.what, `${at}.what`);
    return c;
  };
  list(b.open, 'open').forEach((x, i) => {
    const at = `open[${i}]`, c = call(x, at);
    time(c.closes, `${at}.closes`);
    if (c.market !== null) {
      const m = obj(c.market, `${at}.market`);
      if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(text(m.slug, `${at}.market.slug`))) wrong(`${at}.market.slug`, 'must be the name of one market, as in its address.');
      if (!/^(www\.)?polymarket\.com$/.test(link(m.url, `${at}.market.url`).hostname)) wrong(`${at}.market.url`, 'must be a link to polymarket.com.');
    }
    list(c.guesses, `${at}.guesses`).forEach((y, k) => {
      const on = `${at}.guesses[${k}]`, g = obj(y, on);
      who(g.who, `${on}.who`);
      day(g.day, `${on}.day`);
      if (typeof g.because !== 'string') wrong(`${on}.because`, 'must be text.');
      time(g.locked, `${on}.locked`);
    });
  });
  list(b.done, 'done').forEach((x, i) => {
    const at = `done[${i}]`, c = call(x, at), real = day(c.day, `${at}.day`);
    list(c.guesses, `${at}.guesses`).forEach((y, k) => {
      const on = `${at}.guesses[${k}]`, g = obj(y, on);
      who(g.who, `${on}.who`);
      const days = Math.abs(day(g.day, `${on}.day`) - real) / 86_400_000;
      if (count(g.off, `${on}.off`) !== days) wrong(`${on}.off`, `says ${g.off}, but the two days are ${days} apart.`);
    });
  });
  list(b.scores, 'scores').forEach((x, i) => {
    const at = `scores[${i}]`, s = obj(x, at);
    who(s.who, `${at}.who`);
    count(s.n, `${at}.n`, 1);
    amount(s.off, `${at}.off`);
  });
}

function episode(e: Obj, slug: string): void {
  count(e.n, 'n', 1);
  text(e.summary, 'summary');
  media(e.media, 'media', slug);
  if (e.vote !== null) {
    const v = obj(e.vote, 'vote');
    text(v.a, 'vote.a');
    text(v.b, 'vote.b');
  }
  if (e.winner !== undefined && e.winner !== null) {
    oneOf(e.winner, 'winner', EPISODE_CHOICES);
    if (e.vote === null) wrong('winner', 'is there, but there is no vote.');
  }
}

function page(p: Obj, slug: string): void {
  text(p.summary, 'summary');
  markdown(p.markdown, 'markdown', slug);
  media(p.media, 'media', slug);
  oneOf(p.section, 'section', SECTIONS);
}

function reveals(r: Obj): void {
  if (r.v !== 1) wrong('v', 'must be 1.');
  for (const [key, x] of Object.entries(r)) {
    if (key === 'v') continue;
    id(key, `the name "${key}"`);
    const names = obj(x, key);
    text(names.A, `${key}.A`);
    text(names.B, `${key}.B`);
  }
}

const kindOf = (file: string): Kind | null => file === 'board.json' ? 'board' : (KINDS.find((k) => k !== 'board' && file.startsWith(`${FOLDERS[k]}/`)) ?? null);

/** Says what is wrong as one sentence, or null when it fits. */
function checked(where: string, check: () => void): string | null {
  try {
    check();
    return null;
  } catch (e) {
    if (e instanceof Wrong) return `${where}: ${e.message}`;
    throw e;
  }
}

/** Null when this file fits the agreement, else one sentence with the file and the field. `file` is its path under src/data/square. */
export function problem(file: string, data: unknown): string | null {
  return checked(file, () => {
    if (file === 'reveals.json') return reveals(obj(data, 'the file'));
    const kind = kindOf(file);
    if (!kind) return wrong('the file', 'is not one the agreement knows: tests/, episodes/, pages/, board.json or reveals.json.');
    const d = obj(data, 'the file');
    if (d.v !== 1) wrong('v', 'must be 1.');
    if (d.kind !== kind) wrong('kind', `must be "${kind}" here.`);
    const own = id(d.id, 'id');
    const slug = text(d.slug, 'slug');
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug) || slug.length > 80) wrong('slug', 'may hold small letters, digits and single "-" only, 80 at most.');
    const name = kind === 'board' ? 'board.json' : `${FOLDERS[kind]}/${slug}.json`;
    if (file !== name) wrong('slug', `is "${slug}", so the file must be ${name}.`);
    if (kind === 'board' && (own !== 'board' || slug !== 'board')) wrong(own === 'board' ? 'slug' : 'id', 'must be "board", there is only one.');
    count(d.rev, 'rev', 1);
    text(d.title, 'title');
    time(d.published, 'published');
    if (kind === 'test') test(d, slug);
    else if (kind === 'board') board(d);
    else if (kind === 'episode') episode(d, slug);
    else page(d, slug);
  });
}

/** The same for the picture the Square sends to PUT /api/square/live. */
export function liveProblem(data: unknown): string | null {
  return checked('live', () => {
    const l = obj(data, 'the picture');
    if (l.v !== 1) wrong('v', 'must be 1.');
    time(l.at, 'at');
    for (const f of ['working', 'waiting', 'done']) count(l[f], f);
    if (!/^[0-3]{100}$/.test(text(l.blocks, 'blocks'))) wrong('blocks', 'must be 100 digits from 0 to 3.');
  });
}
/** The same for what the Square gets from GET /api/square/mail. */
export function mailProblem(data: unknown): string | null {
  return checked('mail', () => {
    const m = obj(data, 'the answer');
    if (m.v !== 1) wrong('v', 'must be 1.');
    let last = 0;
    list(m.mail, 'mail').forEach((x, i) => {
      const at = `mail[${i}]`, l = obj(x, at);
      last = count(l.seq, `${at}.seq`, last + 1);
      text(l.key, `${at}.key`);
      oneOf(l.kind, `${at}.kind`, ['message', 'idea']);
      time(l.at, `${at}.at`);
      for (const [f, v] of Object.entries(obj(l.body, `${at}.body`))) if (typeof v !== 'string') wrong(`${at}.body.${f}`, 'must be text.');
    });
    list(m.votes, 'votes').forEach((x, i) => {
      const at = `votes[${i}]`, v = obj(x, at);
      id(v.id, `${at}.id`);
      tally(v, at, 'a' in v ? EPISODE_CHOICES : TEST_CHOICES);
    });
    if (m.signups !== null) count(m.signups, 'signups');
    if (typeof m.more !== 'boolean') wrong('more', 'must be true or false.');
  });
}
/** The same for /square.json. */
export function squareJsonProblem(data: unknown): string | null {
  return checked('square.json', () => {
    const s = obj(data, 'the file');
    if (s.v !== 1) wrong('v', 'must be 1.');
    text(s.commit, 'commit');
    if (s.loops !== undefined) for (const [k, v] of Object.entries(obj(s.loops, 'loops'))) {
      oneOf(k, 'loops', ['A', 'B']);
      const c = obj(v, `loops.${k}`);
      for (const f of ['w', 'h']) if (count(c[f], `loops.${k}.${f}`, 100) > 1280) wrong(`loops.${k}.${f}`, 'must be 1280 at most.');
    }
    list(s.items, 'items').forEach((x, i) => {
      const it = obj(x, `items[${i}]`);
      id(it.id, `items[${i}].id`);
      count(it.rev, `items[${i}].rev`, 1);
      if (it.url !== undefined && (typeof it.url !== 'string' || !HERE.test(it.url))) wrong(`items[${i}].url`, 'must be an address on this site, such as /tests/name/.');
    });
  });
}

/** Small letters, and a gap where a small letter meets a big one, so that DeepSeek, deepseek and Deep Seek read the same. */
const small = (s: string) => s.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').toLowerCase();
/**
 * What to look for: the whole name, and each run of its words from a word to a number ("Opus 5.6" in "Claude Opus 5.6").
 * A word alone is not looked for: a test may be about a haiku or a fable.
 * "Opus 5.6" is also found as opus-5-6, opus56 and filmopus56, but not in "octopus 5.6", and "o3" not in "photo3".
 */
function patterns(name: string): RegExp[] {
  const words = name.split(/\s+/).filter(Boolean), runs = new Set([name]);
  for (let a = 0; a < words.length; a++) for (let b = a + 1; b <= words.length; b++) {
    const run = words.slice(a, b);
    if (/^\P{N}*\p{L}{3}/u.test(run[0]!) && /\p{N}/u.test(run.at(-1)!)) runs.add(run.join(' '));
  }
  return [...runs].flatMap((run) => {
    const parts = small(run).match(/\p{L}+|\p{N}+/gu);
    if (!parts) return [];
    const kind = (part: string) => (/^\p{L}/u.test(part) ? '\\p{L}' : '\\p{N}'), glued = parts.join(''), end = `(?!${kind(parts.at(-1)!)})`;
    const out = [`(?<!${kind(parts[0]!)})${parts.join('[^\\p{L}\\p{N}]*')}${end}`];
    if (glued.length >= 6 && /\p{L}/u.test(glued) && /\p{N}/u.test(glued)) out.push(glued + end);
    return out.map((p) => new RegExp(p, 'u'));
  });
}
/** The text as a reader sees it, twice: as it is, so that alt texts and addresses count, and without tags, so that a tag inside a name does not hide it. */
function readings(raw: string): string[] {
  const t = small(raw.replace(/&#?\w{1,8};|%[0-9a-f]{2}|\\u[0-9a-f]{4}|\\[nrt]/gi, ' '));
  // No tag ends behind the last ">". Looking for one from every "<" there would take for ever.
  const end = t.lastIndexOf('>') + 1;
  return [t, t.slice(0, end).replace(/<[^>]*>/g, ' ') + t.slice(end)];
}

/**
 * One sentence for each place where a name of this OPEN test stands. `published` is what the site publishes about this
 * test only: a place (a file name counts, it is read too) and its text. Names may stand elsewhere, as on the board.
 */
export function leaks(test: Test, reveals: Reveals, published: Record<string, string>): string[] {
  const names = Object.hasOwn(reveals, test.id) ? reveals[test.id] : undefined;
  if (test.state !== 'open' || !isObj(names)) return [];
  const out: string[] = [];
  for (const [place, raw] of Object.entries(published)) {
    const read = [...readings(place), ...readings(raw)];
    // The letter, not the name: this sentence ends up in build logs.
    for (const [letter, name] of Object.entries(names)) if (typeof name === 'string' && patterns(name).some((p) => read.some((t) => p.test(t)))) out.push(`${place}: the name behind ${letter} stands in it, and the test "${test.id}" is still open.`);
  }
  return out;
}

/** Every text in a file, however deep, the names of fields left out. */
function strings(v: unknown): string[] {
  return typeof v === 'string' ? [v] : typeof v === 'object' && v !== null ? Object.values(v).flatMap(strings) : [];
}
/** The pictures and downloads a file names, so that the build can look whether they are there. */
export function sources(data: unknown): string[] {
  return [...new Set(strings(data).flatMap((t) => t.match(/(?<![\w.:/-])\/square\/[a-z0-9-]+\/[\w./-]*\w/g) ?? []))];
}

/** Everything that is wrong in all files together. Empty when the build may go on. */
export function problems(files: Record<string, unknown>): string[] {
  const out: string[] = [], good: [string, Published][] = [], ids = new Map<string, string>(), slugs = new Map<string, string>();
  for (const [file, data] of Object.entries(files)) {
    const p = problem(file, data);
    if (p) out.push(p);
    else if (file !== 'reveals.json') good.push([file, data as Published]);
  }
  for (const [file, d] of good) for (const [field, value, seen] of [['id', d.id, ids], ['slug', d.slug, slugs]] as const) {
    const first = seen.get(value);
    if (first) out.push(`${file}: ${field} "${value}" is already in ${first}.`);
    else seen.set(value, file);
  }
  const r = files['reveals.json'], known = isObj(r) && !problem('reveals.json', r) ? (r as Reveals) : null, tests = good.filter((g): g is [string, Test] => g[1].kind === 'test');
  // A test that does not fit is no reason to say that its names belong to nothing.
  const all = new Set(Object.entries(files).flatMap(([f, d]) => (f.startsWith('tests/') && isObj(d) && typeof d.id === 'string' ? [d.id] : [])));
  for (const key of Object.keys(known ?? {})) if (key !== 'v' && !all.has(key)) out.push(`reveals.json: ${key} belongs to no test.`);
  for (const [file, t] of tests) {
    if (t.entries.length !== 2) continue;
    if (!known || !Object.hasOwn(known, t.id)) {
      if (!isObj(r) || known) out.push(`reveals.json: ${t.id} is missing, the names for ${file}.`);
      continue;
    }
    out.push(...leaks(t, known, { [file]: strings(t).join('\n') }));
  }
  return out;
}

/** What /square.json says: everything in this build, with its revision. `url` is the site's to say: where each one stands, or nothing. */
export function squareJson(files: Record<string, unknown>, commit: string, url: (item: Item) => string | null | undefined = () => null, loops?: Cuts): SquareJson {
  const items = Object.entries(files).flatMap(([file, d]) => {
    if (file === 'reveals.json' || !isObj(d)) return [];
    const at = url(d as unknown as Item);
    return [{ id: String(d.id), rev: Number(d.rev), ...(at ? { url: at } : {}) }];
  });
  return { v: 1, commit, items: items.sort((a, b) => (a.id < b.id ? -1 : 1)), ...(loops ? { loops } : {}) };
}
