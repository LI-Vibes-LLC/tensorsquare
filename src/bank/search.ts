// Passage and fact matching. Exact names, amounts and paths count most, then whole and partial words, then near spellings.
// Every query is filtered to the caller's projects inside SQL, and word weights are computed from those projects only,
// so nothing about another project changes what a caller sees or how it is ordered beyond FTS5's own candidate order.
import type { Db, Row } from '../core/db.ts';
import type { Fact } from './schema.ts';
import { canon, editDistance, isStop, LEAST, nearLimit, norm, split, words, type Term } from './text.ts';

export type Match = 'exact' | 'partial' | 'near';
export interface PassageHit {
  pid: number;
  evidence: string;
  project: string;
  at: number;
  /** The whole passage. The first `lead` characters are a question someone else asked. */
  text: string;
  lead: number;
  score: number;
  match: Match;
  /** Share of the query's terms found in the passage (0..1), and whether every exact term was found as written. */
  coverage: number;
  exactAll: boolean;
}

const CAP = 2000;
/** The number of a passage in the index is the number of its thing, times this, and which of its passages it is. The longest text there may be has fewer. */
const PARTS = 4096;
export const spot = (n: number, seq: number) => n * PARTS + seq;
export const thingOf = (id: number) => Math.floor(id / PARTS);
/** The word that says which project a passage belongs to. No text can hold it (see `indexed`), and nobody can ask for it: `words` gives letters and digits only. */
const mark = (project: number) => `\ue000${project}`;
/** A passage as the index reads it. */
export const indexed = (text: string, project: number) => `${text.replaceAll('\ue000', ' ')} ${mark(project)}`;
/** The passages of a thing: `whole` is the question that was asked, if any, and its text. */
export const cutAt = (whole: string, starts: number[], seq: number) => whole.slice(starts[seq], starts[seq + 1]).trimEnd();
export const startsOf = (s: string | null) => (s ? s.split(' ').map(Number) : []);
export const wholeOf = (r: Row) => (r.asked ? `${r.asked}\n${r.text}` : (r.text as string));
const inList = (n: number) => Array.from({ length: n }, () => '?').join(',');
/** The same list filled up to one of a few lengths. Each length is a statement of its own that stays in memory, and a search asks for any number of things. */
export const filled = <T>(l: T[]): T[] => { let n = 4; while (n < l.length) n *= 2; return l.length ? [...l, ...Array.from({ length: n - l.length }, () => l.at(-1)!)] : l; };
const phrase = (tokens: string[]) => `"${tokens.join(' ').replace(/"/g, '')}"`;

/** Words with the same meaning in our small synonym table, the word itself first. */
function variants(w: string): string[] {
  const c = canon(w);
  return c === w ? [w] : [w, c];
}

/** Where to look: the projects' own marks in the index, or, for very many projects, by name. Null: everywhere, because every project there is was asked for. */
interface Scope { marks: string | null; names: string[] | null; asOf: number | null }
function scopeOf(db: Db, projects: string[], asOf: number | null): Scope & { total: number } {
  const all = db.all('SELECT key, n FROM bank_projects'), want = new Set(projects), mine = all.filter((p) => want.has(p.key));
  // How many passages there are, counted again only after something was kept or taken away.
  const total = mine.reduce((sum, { n }) => sum + db.kept(`passages ${n}`, ['bank_fts'], () => db.get('SELECT count(*) AS c FROM bank_fts WHERE bank_fts MATCH ?', phrase([mark(n)]))!.c as number), 0);
  const every = mine.length === all.length, few = mine.length <= 200;
  return { marks: every || !few ? null : mine.map((p) => phrase([mark(p.n)])).join(' OR '), names: every || few ? null : mine.map((p) => p.key), asOf, total: total || 1 };
}
/** The newest passages that match, by number. As one text, because a row for each would cost three times as much as finding them. */
function ids(db: Db, match: string, o: Scope): number[] {
  const slow = o.names !== null || o.asOf !== null;
  const sql = `SELECT group_concat(r, ' ') AS x FROM (SELECT f.rowid AS r FROM bank_fts f${slow ? ` JOIN bank_evidence e ON e.n = f.rowid / ${PARTS}` : ''} WHERE bank_fts MATCH ?${o.names ? ` AND e.project IN (${inList(o.names.length)})` : ''}${o.asOf === null ? '' : ' AND e.at <= ?'} ORDER BY f.rowid DESC LIMIT ${CAP})`;
  try {
    const x = db.get(sql, o.marks ? `(${match}) AND (${o.marks})` : match, ...(o.names ?? []), ...(o.asOf === null ? [] : [o.asOf]))!.x as string | null;
    return x ? x.split(' ').map(Number) : [];
  } catch {
    return []; // A query FTS5 cannot parse finds nothing rather than failing the search.
  }
}
/** What the index reads in another way than `norm` and `words` do: letters that stand for others, such as ﬁ, ² or ™, and signs of somebody's own (test/bank-store.test.ts holds this against the index itself). And a long gap, because then few words can lie in many passages. */
export const ODD = /[\u00aa\u00b2\u00b3\u00b9\u00ba\u00bc-\u00be\u0132\u0133\u013f\u0140\u0149\u01c4-\u01cc\u01f1-\u01f3\u02e3\u1d2e-\u1dbf\u1e9a\u2070-\u209f\u20a8\u2100-\u213b\u2150-\u218b\u2460-\u24ff\u3250-\u33ff\ua7f4\ue000-\uf8ff\ufb00-\ufb06\uff10-\uff5a\u{107a5}\u{1cce6}-\u{1ccf9}\u{1d400}-\u{1d7ff}\u{1f100}-\u{1f190}\u{1fbf0}-\u{1fbf9}\u{f0000}-\u{10ffff}]|\s{40}/u;
/**
 * The things that may hold a quote, by number. Only one of these can, or one that is `ODD`. Null: nobody can say without reading.
 * A text lies in the index in passages, and a quote may stand on the edge of two. So it is cut into one piece more than there can be edges in it, and one of them is whole.
 */
export function thingsWith(db: Db, quote: string): number[] | null {
  const all = words(quote), count = 2 + Math.floor((quote.length + 39 * (all.length - 1)) / LEAST), pieces: string[] = [];
  if (all.length < count) return null;
  for (let i = 0; i < count; i++) {
    // The longest run of plain words in it. Letters of other scripts may be read in another way.
    let best: string[] = [], run: string[] = [];
    for (const w of all.slice(Math.floor((i * all.length) / count), Math.floor(((i + 1) * all.length) / count))) if ((run = /^[a-z0-9]{1,40}$/.test(w) ? [...run, w] : []).length > best.length) best = run;
    if (!best.length) return null;
    pieces.push(phrase(best));
  }
  const x = db.get(`SELECT group_concat(DISTINCT rowid / ${PARTS}) AS x FROM bank_fts WHERE bank_fts MATCH ?`, pieces.join(' OR '))!.x as string | null;
  return x ? x.split(',').map(Number) : [];
}
/** The words that were ever written here and are spelled nearly like this one: the same first letter, and one or two letters off. */
function nearWords(db: Db, w: string): string[] {
  const max = nearLimit(w), first = w.codePointAt(0)!;
  return db.all('SELECT word AS term FROM bank_words WHERE word >= ? AND word < ? AND length(word) BETWEEN ? AND ?', String.fromCodePoint(first), String.fromCodePoint(first + 1), w.length - max, w.length + max)
    .map((r) => ({ term: r.term as string, off: editDistance(r.term as string, w, max) })).filter((x) => x.off <= max).sort((a, b) => a.off - b.off).slice(0, 60).map((x) => x.term);
}

/** How a term is looked for in a text: null for a plain word, which is compared whole. */
const literals = new WeakMap<Term, RegExp | null>();
function literalOf(t: Term): RegExp | null {
  let re = literals.get(t);
  if (re === undefined) {
    const lit = norm(t.text);
    // Whole terms only: $24 is not in $240, and B-77 is not in B-770. Any run of spaces is one space.
    re = t.tokens.length === 1 && /^[\p{L}\p{N}]+$/u.test(lit) ? null : new RegExp(`(?<![\\p{L}\\p{N}])${lit.split(/\s+/).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+')}(?![\\p{L}\\p{N}])`, 'u');
    literals.set(t, re);
  }
  return re;
}
/** Does normalized text contain the term as written (amounts, paths, phrases), or the word itself (names)? */
export function hasLiteral(textNorm: string, textWords: { has(w: string): boolean }, t: Term): boolean {
  const re = literalOf(t);
  return re ? re.test(textNorm) : textWords.has(t.tokens[0]!);
}

/**
 * The passages that fit, the best first. Give it only as long as more are wanted: the texts are read a few at a time, and one is handed
 * out as soon as nothing that was not read yet can come before it. `sure`: only what may hold every exact term and this share of all terms.
 */
export function* searchPassages(db: Db, terms: Term[], projects: string[], o: { asOf: number | null; limit: number; sure?: number; extra?: Map<number, number> }): Generator<PassageHit> {
  if (!projects.length || !terms.length) return;
  const scope = scopeOf(db, projects, o.asOf), total = scope.total;
  const idf = (df: number) => Math.log(1 + total / Math.max(1, df));
  const score = new Map<number, number>();
  const add = (id: number, s: number) => score.set(id, (score.get(id) ?? 0) + s);
  // For each term, which passages matched and how: checked against the text later. `cut`: there are more than were looked at.
  const perTerm: { t: Term; kind: Map<number, { m: Match; w: number }>; cut: boolean }[] = [];
  for (const t of terms) {
    const kind = new Map<number, { m: Match; w: number }>();
    let cut = false;
    const look = (match: string) => { const hit = ids(db, match, scope); cut ||= hit.length === CAP; return hit; };
    if (t.exact) {
      const hit = look(phrase(t.tokens));
      const w = 3 * idf(hit.length);
      for (const id of hit) kind.set(id, { m: 'exact', w }), add(id, w);
    } else {
      const w = t.text;
      for (const v of variants(w)) {
        const hit = look(phrase([v]));
        const x = (v === w ? 1 : 0.8) * idf(hit.length);
        for (const id of hit) if (!kind.has(id)) kind.set(id, { m: 'partial', w: x }), add(id, x);
      }
      if (w.length >= 4) {
        const hit = look(`${phrase([w])}*`);
        const x = 0.6 * idf(hit.length);
        for (const id of hit) if (!kind.has(id)) kind.set(id, { m: 'partial', w: x }), add(id, x);
      }
    }
    // Near spellings only for a word that found nothing as written.
    if (!kind.size && nearLimit(t.tokens[0] ?? '') > 0 && t.tokens.length === 1) {
      const like = nearWords(db, t.tokens[0]!);
      if (like.length) {
        const found = look(like.map((x) => phrase([x])).join(' OR '));
        const x = 0.5 * idf(found.length);
        for (const id of found) kind.set(id, { m: 'near', w: x }), add(id, x);
      }
    }
    perTerm.push({ t, kind, cut });
  }
  // A meaning index, when one exists, adds its own candidates with a modest weight. Keyword search never waits on it.
  if (o.extra) for (const [id, s] of o.extra) add(id, s);
  const top = [...score].sort((a, b) => b[1] - a[1] || b[0] - a[0]).slice(0, Math.max(60, o.limit * 6));
  if (!top.length) return;
  // Coverage is read from the text itself: the lists above are cut off after the newest, the passage is not. So a term from such a list can still add a little.
  const floor = Math.log(1 + total / CAP), most = ([id, s]: [number, number]) => perTerm.reduce((n, { t, kind, cut }) => n + (cut && !kind.has(id) ? (t.exact ? 3 : 1) * floor : 0), s);
  // The wall between projects is checked again here, on the things themselves.
  const wall = new Set(projects), nums = filled([...new Set(top.map((x) => thingOf(x[0])))]);
  const things = new Map(db.all(`SELECT n, id, project, at FROM bank_evidence WHERE n IN (${inList(nums.length)})`, ...nums).filter((r) => wall.has(r.project)).map((r) => [r.n as number, r]));
  const may = (id: number) => o.sure === undefined || (perTerm.every(({ t, kind, cut }) => !t.exact || cut || kind.has(id)) && perTerm.filter(({ kind, cut }) => cut || kind.has(id)).length / perTerm.length >= o.sure);
  const left = top.filter(([id]) => things.has(thingOf(id)) && may(id)).map((x) => ({ id: x[0], s: x[1], most: most(x), thing: things.get(thingOf(x[0]))! })).sort((a, b) => b.most - a.most || b.thing.at - a.thing.at);
  // One passage per piece of evidence, and one copy of text that was imported twice.
  const seenEv = new Set<string>(), seenText = new Set<string>(), texts = new Map<number, { whole: string; starts: number[]; before: number }>();
  let ready: (PassageHit & { flat: string })[] = [];
  while (left.length || ready.length) {
    const some = left.splice(0, 12), want = filled([...new Set(some.map((x) => thingOf(x.id)))].filter((n) => !texts.has(n)));
    if (want.length) for (const r of db.all(`SELECT n, asked, text, starts FROM bank_evidence WHERE n IN (${inList(want.length)})`, ...want)) texts.set(r.n, { whole: wholeOf(r), starts: startsOf(r.starts), before: r.asked ? r.asked.length + 1 : 0 });
    for (const { id, s, thing } of some) {
      const r = texts.get(thingOf(id)), seq = id % PARTS;
      if (r?.starts[seq] !== undefined) ready.push(weighPassage(id, s, thing, cutAt(r.whole, r.starts, seq), r.before - r.starts[seq]!, perTerm, floor, o.extra));
    }
    ready.sort((a, b) => b.score - a.score || b.at - a.at);
    const next = left.length ? left[0]!.most : -Infinity;
    let n = 0;
    for (; n < ready.length && ready[n]!.score >= next; n++) {
      const { flat, ...hit } = ready[n]!;
      if (seenEv.has(hit.evidence) || seenText.has(flat)) continue;
      seenEv.add(hit.evidence);
      seenText.add(flat);
      yield hit;
    }
    ready = ready.slice(n);
  }
}
function weighPassage(id: number, s0: number, thing: Row, text: string, before: number, perTerm: { t: Term; kind: Map<number, { m: Match; w: number }> }[], floor: number, extra?: Map<number, number>): PassageHit & { flat: string } {
  const textNorm = norm(text), textWords = { has: (w: string) => wordAt(textNorm, w, true) };
  let s = s0, found = 0, exactAll = true, match: Match = 'near';
  for (const { t, kind } of perTerm) {
    const k = kind.get(id);
    if (t.exact) {
      if (hasLiteral(textNorm, textWords, t)) {
        found++;
        match = 'exact';
        if (!k) s += 3 * floor;
      } else {
        exactAll = false;
        // Same words, different form ("24" for "$24"): keep a little credit, not the exact weight.
        if (k) s -= k.w * 0.85;
      }
      continue;
    }
    const w = t.text;
    if (variants(w).some((v) => textWords.has(v)) || (w.length >= 4 && wordAt(textNorm, w, false))) {
      found++;
      if (match === 'near') match = 'partial';
      if (!k) s += floor;
    } else if (k?.m === 'near') found += 0.75;
  }
  if (extra?.has(id) && match === 'near' && !found) match = 'partial';
  return { pid: id, evidence: thing.id, project: thing.project, at: thing.at, text, lead: Math.max(0, Math.min(text.length, before)), score: s, match, coverage: found / perTerm.length, exactAll, flat: textNorm.replace(/\s+/g, ' ') };
}
/** Is this one of its words, or, not `whole`, does one begin like this? The same as cutting it into words and looking there, for a tenth of the work. */
function wordAt(textNorm: string, w: string, whole: boolean): boolean {
  const inside = (i: number) => /[\p{L}\p{N}]/u.test(String.fromCodePoint(textNorm.codePointAt(i)!));
  // A letter outside the basic plane is two units long, and the one before may be its second half.
  const before = (i: number) => i > 0 && inside(i > 1 && /[\udc00-\udfff]/.test(textNorm[i - 1]!) ? i - 2 : i - 1);
  for (let i = textNorm.indexOf(w); i >= 0; i = textNorm.indexOf(w, i + 1)) if (!before(i) && (!whole || i + w.length >= textNorm.length || !inside(i + w.length))) return true;
  return false;
}

/** One decision through its versions, or the reports nobody settled, and how it fits a question. */
export interface Part {
  by: 'settled' | 'report';
  project: string;
  key: string;
  versions: Fact[];
  /** The version that would answer: the one in force then, or else the last one there was. Of reports, the one that fits best. */
  live: Fact;
  /** Its own words are enough. Without it, only another way to ask that somebody wrote down made it fit. */
  own: boolean;
  /** Every word of the question is in it, as written. */
  complete: boolean;
  score: number;
}
export interface FactGroup {
  project: string;
  key: string;
  versions: Fact[];
  score: number;
  /** The version that would answer carries what the question names, and most of its other words. */
  confident: boolean;
  match: Match;
  /** What made it fit best: something the owner settled, or only a report nobody settled. One never speaks for the other. */
  by: 'settled' | 'report';
  /** The version that fits best. */
  hit: Fact;
  /** What may answer: each decision on this subject, and each report, that fits by itself. */
  parts: Part[];
  /** A version that fits, but that something else took the place of, was retired, or begins later. It is no answer, and worth saying. */
  aside: Fact[];
}

/** All versions of one decision together, by project and subject. */
export function groupFacts(facts: Fact[]): Map<string, Fact[]> {
  const groups = new Map<string, Fact[]>();
  for (const f of facts) {
    const k = groupKey(f);
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(f);
  }
  return groups;
}
export const groupKey = (f: Fact) => `${f.project}\u0000${keyFor(f)}`;

/** The settled one in force at a moment. */
export const inForce = (versions: Fact[], t: number): Fact | null => versions.filter((f) => f.level === 'settled' && f.from <= t && (f.to === null || f.to > t)).sort((a, b) => b.from - a.from || b.recorded - a.recorded)[0] ?? null;

/** Versions that took each other's place are one decision. One that was retired ends there: the same subject settled again later is another decision. */
function decisions(settled: Fact[]): Fact[][] {
  const out: Fact[][] = [], left = new Set([...settled].sort((a, b) => a.from - b.from || a.recorded - b.recorded));
  for (const f of left) {
    const one = [f];
    left.delete(f);
    for (let i = 0; i < one.length; i++) for (const x of left) if (x.id === one[i]!.replacedBy || x.replacedBy === one[i]!.id || x.replaces === one[i]!.id || x.id === one[i]!.replaces) one.push(x), left.delete(x);
    out.push(one.sort((a, b) => a.from - b.from || a.recorded - b.recorded));
  }
  return out;
}

/** What a fact says, taken apart once. The facts stay in memory between questions (Bank.factsIn), and this with them. */
interface Read { norm: string; words: string[]; raw: Set<string>; bag: Set<string>; subj: Set<string>; own: Set<string> }
const readings = new WeakMap<Fact, Read>();
function readOf(f: Fact): Read {
  let r = readings.get(f);
  if (!r) {
    const n = norm(`${f.subject} ${f.statement} ${f.value ?? ''} ${f.exception ?? ''}`), w = split(n);
    readings.set(f, (r = { norm: n, words: w, raw: new Set(w), bag: new Set(w.map(canon)), subj: new Set(words(f.subject).map(canon)), own: namesIn(f) }));
  }
  return r;
}
/** How one version fits a question, by its own words or with one other way to ask it. */
interface Fit { f: Fact; score: number; match: Match; fits: boolean; complete: boolean }

/**
 * Match questions against facts, grouped by subject so all versions of one decision travel together. Any version may help to find a subject.
 * Only the one that would answer says whether it does: what the question names must stand in that one. What an earlier or a later version said, or a report, never vouches for it.
 * `at`: the moment that is asked about. `dated`: the question names it, so what came later has no say. `question`: as it was asked. `names`: the words projects go by, which are nobody's name.
 * `implied`: the name of the project that is asked about, left out of the terms. A subject that carries it is about what was asked, as if it had been compared.
 * `lone`: projects that go by one word, and which. Written small it may be just a word, so it only counts against what does not hold it.
 */
export function matchFacts(facts: Fact[], terms: Term[], o: { quals?: string[]; at?: number; dated?: boolean; question?: string; names?: Set<string>; implied?: Set<string>; lone?: Map<string, string[]> } = {}): FactGroup[] {
  const groups = groupFacts(facts), quals = o.quals ?? [], at = o.at ?? Date.now(), question = o.question ?? '', aims = aimsOf(question), apart = phrasesOf(question, terms), check = CHECK.test(question);
  const out: FactGroup[] = [];
  const wordsOf = (f: Fact) => readOf(f).words;
  // As written, save that Mondays are a Monday.
  const literal = (textNorm: string, bag: Set<string>, t: Term) => hasLiteral(textNorm, bag, t) || (t.tokens.length === 1 && DAYS.test(t.text) && bag.has(single(t.text)));
  const like = (a: string, b: string) => a === b || (a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a)));
  for (const [k, versions] of groups) {
    const [project, key] = k.split('\u0000') as [string, string];
    const known = (f: Fact) => !o.dated || f.from <= at, every = versions.filter((f) => f.level === 'settled'), settled = every.filter(known), reports = versions.filter((f) => f.status === 'suggested' && known(f));
    const pastNorm = settled.map((f) => readOf(f).norm).join(' \n '), pastWords = new Set(settled.flatMap(wordsOf)), values = norm(settled.map((f) => f.value ?? '').join(' \n ')), was = new Set(words(values)), loose = settled.some((f) => f.value === null);
    const kq = key.split(' ').filter((w) => QUALIFIERS.has(w));
    /** `ask`: each line is tried on its own, words are never pooled. `rest`: the other versions of this subject. */
    const weigh = (f: Fact, ask: string | null, rest: Fact[]): Fit | null => {
      const { norm: textNorm, raw: bagRaw, bag, subj, own } = readOf(f), told = new Set(rest.flatMap(wordsOf).map(canon)), present = new Set<string>(), missing = new Set<string>();
      const other = new Set(ask === null ? [] : words(ask).filter((w) => !isStop(w)).map(canon));
      let score = 0, wordTerms = 0, wordHits = 0, otherHits = 0, subjHits = 0, exact = 0, match: Match = 'exact', fits = true, complete = true;
      const near = (w: string) => {
        const max = nearLimit(w);
        return max > 0 ? [...bag].filter((x) => x[0] === w[0] && editDistance(x, w, max) <= max) : [];
      };
      const hits = new Set<string>(), about = (w: string, as = w) => { if ([...subj].some((x) => x === w || (x.length >= 4 && like(x, w)))) subjHits++, hits.add(as); };
      for (const t of terms) {
        if (t.exact) {
          if (literal(textNorm, bagRaw, t)) (score += 3), exact++, t.tokens.forEach((x) => present.add(x));
          else if (f.level === 'settled' && literal(pastNorm, pastWords, t)) {
            // "Is it still $24?" is about this price, whatever it is now. A name or a number of something else that only an older version holds is another matter.
            score += 1.5;
            if (literal(values, was, t) ? /\d/.test(t.text) || check : loose && /^[$£€]?\d/.test(t.text)) exact++;
            else fits = false;
          } else {
            // Marie is not Maria. A name that is only like another may be shown, and does not answer.
            fits = false;
            if (t.tokens.length !== 1 || !near(t.tokens[0]!).length) { complete = false; continue; }
            (score += 1.5), (match = 'near');
          }
          t.tokens.forEach((x) => about(canon(x), x));
          continue;
        }
        wordTerms++;
        const w = canon(t.text), part = bag.has(w) ? [] : [...bag].filter((x) => like(x, w)), close = bag.has(w) || part.length ? [] : near(w);
        if (bag.has(w)) (score += subj.has(w) ? 1.5 : 1), wordHits++;
        else if (part.some((x) => !own.has(x))) (score += 0.6), wordHits++, match === 'exact' && (match = 'partial');
        else if (close.some((x) => !own.has(x))) (score += 0.5), (wordHits += 0.75), (match = 'near'), (complete = false);
        else if ([...other].some((x) => like(x, w))) {
          // Half the weight of the decision's own words, so those win when both fit.
          (score += 0.5), wordHits++, otherHits++, (match = match === 'exact' ? 'partial' : match);
          continue;
        } else {
          complete = false;
          // "A month" is mostly said in passing. It only tells versions apart when this one says "a year".
          if (PERIOD.test(t.text) && ![...bagRaw].some((x) => PERIOD.test(x))) { wordTerms--; continue; }
          if (part.length || close.length) (score += 0.5), (match = 'near');
          missing.add(t.text);
          // It is not in this one. If another version is what speaks of it, then this one is about something else.
          if (part.length || close.length || (!(check && was.has(t.text)) && [...told].some((x) => like(x, w)))) fits = false;
          continue;
        }
        about(w, t.text);
      }
      if (score <= 0) return null;
      if (o.implied && [...subj].some((x) => o.implied!.has(x))) subjHits++;
      // Nor is it for "john" when it does not speak of john. "For the Pro tier" is said by its name.
      if (aims.some((l) => l.some((x) => missing.has(x)) && !l.some((x) => present.has(x))) || apart(missing, hits) || [...missing].some((x) => o.lone?.get(x)?.some((p) => p !== project))) fits = false;
      // A question about the price before launch is not answered by the price after launch.
      if (quals.length) {
        for (const q of quals) if (kq.includes(q)) score += 1.5;
        for (const w of kq) if (!quals.includes(w)) (score -= 1.5), (fits = false);
        // Nor past a "without" that is nowhere in it. "Before" and "after" are mostly said in passing: "Where do builds land after a release?"
        if (quals.some((q) => EXCLUDES.has(q) && !bagRaw.has(q) && !(ask !== null && qualifiersOf(ask).includes(q)))) fits = false;
      }
      // One shared word from another way to ask is not enough: two terms must match before it counts as the subject,
      // and most of the question must fit. At half, questions about something nearby got this decision as their answer.
      fits &&= ((ask !== null && bareLine(ask) === bareLine(question)) || (subjHits >= 1 || (otherHits >= 1 && wordHits + exact >= 2)) && (!wordTerms || wordHits / wordTerms >= (otherHits ? 0.75 : 0.5))) && canAnswer(question, f, otherHits > 0, o.names);
      return { f, score, match, fits, complete: fits && complete && !otherHits };
    };
    const asks = (f: Fact) => [...new Set((f as Fact & { asks?: string[] }).asks ?? [])], best = (l: (Fit | null)[]) => l.filter((x) => x !== null).sort((x, y) => Number(y.fits) - Number(x.fits) || y.score - x.score)[0] ?? null;
    const parts: Part[] = [], aside: Fact[] = [], found: Fit[] = [];
    const take = (by: Part['by'], line: Fact[], f: Fact, own: Fit | null, more: Fit | null) => {
      const x = own?.fits ? own : more?.fits ? more : null;
      if (x) parts.push({ by, project, key, versions: line, live: f, own: x === own, complete: x === own && x.complete, score: x.score });
      return x;
    };
    for (const full of decisions(every)) {
      const line = full.filter(known);
      if (!line.length) continue;
      const live = inForce(line, at) ?? [...line].sort((a, b) => Number(b.from <= at) - Number(a.from <= at) || b.from - a.from || b.recorded - a.recorded)[0]!, own = new Map(line.map((f) => [f, weigh(f, null, every.filter((x) => x !== f))]));
      // Other ways to ask, written when it was saved. Only the lines of the version that would answer count: one the owner took out stays out.
      const more = best(asks(live).map((x) => weigh(live, x, every.filter((y) => y !== live))));
      take('settled', full, live, own.get(live)!, more);
      found.push(...[...own.values(), more].filter((x) => x !== null));
      for (const [f, x] of own) if (x?.complete && f !== live) aside.push(f);
    }
    for (const f of reports) {
      // A line beside a report steers nothing while the owner has settled something on that subject.
      const rest = versions.filter((x) => x !== f), own = weigh(f, null, rest), more = settled.length ? null : best(asks(f).map((x) => weigh(f, x, rest)));
      if (f.from <= at) take('report', [f], f, own, more);
      found.push(...[own, more].filter((x) => x !== null));
    }
    // For finding, what fits goes first, and what is settled before what is not.
    const one = (level: boolean) => best(found.filter((x) => (x.f.level === 'settled') === level)), s = one(true), n = one(false), top = s && n ? (Number(n.fits) > Number(s.fits) || (!s.fits && n.score > s.score) ? n : s) : s ?? n;
    if (top) out.push({ project, key, versions, score: top.score, confident: top.fits, match: top.match, by: top.f.level === 'settled' ? 'settled' : 'report', hit: top.f, parts, aside });
  }
  return out.sort((a, b) => Number(b.confident) - Number(a.confident) || b.score - a.score);
}

const bareLine = (s: string) => words(s).join(' ');
/** What a decision says besides its value: the words that stay when only the amount, the name or the day changes. "Harbor Street 4" is nothing but a value. */
const frame = (f: Fact) => { if (f.value === null && (f.statement.match(/[\p{L}\p{N}]+/gu) ?? []).every((w) => !/^\p{Ll}/u.test(w) || isStop(norm(w)))) return new Set<string>(); const gone = new Set([...words(f.value ?? ''), ...namesIn(f), ...words(f.subject)]); return new Set(words(negated(f.statement)).filter((w) => (QUALIFIERS.has(w) || !isStop(w)) && !gone.has(w) && !/\d/.test(w) && !DAYS.test(w)).map(canon)); };
/** Is the later one still the same thing, with another value? "Lee handles sales only" is not what "Mira handles payroll" was, though it took its place. */
export function sameThing(a: Fact, b: Fact): boolean {
  if (keyOf(a.subject) !== keyOf(b.subject)) return false;
  const x = frame(a), y = frame(b);
  return !y.size || [...y].filter((w) => x.has(w)).length >= Math.max(x.size, y.size) * 0.6;
}
/** "Is it still $24?" asks about what was so before. */
const CHECK = /^\s*(?:is|are|was|were|do|does|did|has|have|had|can|should|will)\b|\bstill\b/i;
/** What a question is for: "the refund approver for john". An answer that does not speak of it is about somebody or something else. */
const aimsOf = (q: string) => [...negated(q).matchAll(/\bfor\s+([^?.!,;:]+)/gi)].map((m) => words(m[1]!.split(/\b(?:in|on|at|of|to|with|by|from|and|or|per|during|after|before|when|if|that|which|who|is|are|was|were|does|do|did|has|have|can|will|should)\b/i)[0]!).filter((w) => !isStop(w)));

const AUX = /^(?:do|does|did|can|could|should|will|would|must|may|might|shall)$/, BE = /^(?:is|are|was|were|am|be|been|get|gets|got)$/, PRONOUN = /^(?:i|we|you|they|he|she|it|one|people|someone|somebody|anyone|anybody|everyone)$/;
const EDGE = /^(?:in|on|at|of|to|for|from|with|by|per|before|after|since|until|during|without|and|or|but|if|when|where|while|because|that|which|than|as)$/, PARTICLE = /^(?:up|off|out|down|over|back|away|again|now|today|then|there|here|\p{L}+ly)$/u;
/** Words that ask for the thing itself or only stress it: "the exact price", "the branch name". */
const LIGHT = new Set('exact exactly precise precisely actual actually official usual usually normal normally regular regularly correct proper right specific particular certain overall whole entire agreed given many much several ready available able due'.split(' '));
/** Words that only say what sort of thing something is, or ask for the thing itself: "the backup job" is the backup. */
const PLAIN = new Set('name names number numbers value amount figure kind type sort date day time hour setting choice rule policy decision job jobs run process task server servers system service tool thing item'.split(' ')), /** Whoever is meant anyway: "customer refund requests" are refund requests. */
  ANYBODY = new Set('client clients customer customers user users person persons member members team company'.split(' '));
/**
 * Which words of a question tell what it is about from something that only sounds alike: "student" in "the student default plan", "payroll" in "the payroll contact", "nonprofits" in "do nonprofits pay".
 * A word does so beside another one of the same phrase, before it or as what it names, and as the one who does something. A verb does not, nor what stands after a name ("the Pro tier").
 * "Which git branch do we ship from?" says by the rest of it which branch is meant, so there "git" is only a kind.
 * Gives a check: is one of the words that are missing such a word? `subject`: the words that stand in the subject of what is looked at.
 */
export function phrasesOf(q: string, terms: Term[]): (missing: Set<string>, subject?: Set<string>) => boolean {
  const plain = new Map(terms.filter((t) => t.tokens.length === 1).map((t) => [t.tokens[0]!, t.exact])), runs: { of: { w: string; name: boolean }[]; which: boolean }[] = [], doers: string[][] = [];
  for (const part of negated(q.replace(/"[^"]*"/g, ' , ')).split(/[,;:!?()\n]|\.\s/)) {
    const l = (part.match(/[\p{L}\p{N}'’]+/gu) ?? []).map((x) => norm(x.replace(/['’]s$/, '').replace(/['’]/g, ''))), verbs = new Set<number>();
    l.forEach((w, i) => {
      if (/^who$/.test(w) && l[i + 1] && !BE.test(l[i + 1]!) && !AUX.test(l[i + 1]!)) verbs.add(i + 1);
      const aux = AUX.test(w), be = BE.test(w);
      if (!aux && !be) return;
      let end = i + 1;
      while (end < l.length && !EDGE.test(l[end]!)) end++;
      if (aux && PRONOUN.test(l[i + 1] ?? '')) return void verbs.add(i + 2);
      let last = end - 1;
      while (last > i + 1 && (PARTICLE.test(l[last]!) || PERIOD.test(l[last]!))) last--;
      if (last > i + 1 && (aux || /(?:ed|en|ing)$|^(?:sent|due|made|paid|kept|held|done|put|set|run|open|sold|built|left)$/.test(l[last]!))) verbs.add(last);
      // Who or what does it: all of the phrase before the verb.
      if (aux && verbs.has(last)) doers.push(l.slice(i + 1, last).filter((x) => !isStop(x)));
    });
    let run: { w: string; name: boolean }[] = [], which = false;
    const close = () => { if (run.length > 1) runs.push({ of: run, which }); run = []; };
    l.forEach((w, i) => {
      if (isStop(w) || verbs.has(i) || EDGE.test(w)) return close();
      if (!run.length) which = /^(?:which|what)$/.test(l[i - 1] ?? '');
      if (!LIGHT.has(w) && !ANYBODY.has(w) && !PERIOD.test(w) && !DAYS.test(w)) run.push({ w, name: plain.get(w) ?? true });
    });
    close();
  }
  return (missing, subject = new Set()) => runs.some(({ of: r, which }) => !(which && [...plain.keys()].some((w) => subject.has(w) && !r.some((x) => x.w === w))) && r.some(({ w }, i) => missing.has(w) && (r.slice(i + 1).some((x) => !missing.has(x.w)) || (!PLAIN.has(w) && r.slice(0, i).some((x) => !missing.has(x.w)) && !r.slice(0, i).findLast((x) => !missing.has(x.w))!.name))))
    || doers.some((l) => l.length > 0 && l.every((w) => missing.has(w)) && !l.some((w) => ANYBODY.has(w)));
}
/** The same check for words that somebody wrote down: does this text leave out what tells the question apart, or speak of somebody whose name is only like the one that is asked about? */
export function leavesOut(q: string, terms: Term[], lone: Map<string, string[]> = new Map()): (text: string, project: string) => boolean {
  const apart = phrasesOf(q, terms), aims = aimsOf(q), like = (a: string, b: string) => canon(a) === canon(b) || (a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a)));
  return (text, project) => {
    const has = [...new Set(words(text))], missing = new Set(terms.filter((t) => !t.exact && !has.some((x) => like(x, t.text))).map((t) => t.text)), names = new Set(named(text, true));
    return apart(missing) || [...missing].some((x) => lone.get(x)?.some((p) => p !== project)) || aims.some((l) => l.some((x) => missing.has(x)) && l.every((x) => missing.has(x) || isStop(x)))
      || [...missing].some((x) => { const max = nearLimit(x); return max > 0 && [...names].some((y) => y[0] === x[0] && editDistance(y, x, max) <= max); });
  };
}
const single = (w: string) => (DAYS.test(w) ? w.replace(/s$/, '') : w);
const PERIOD = /^(?:dai|week|month|quarter|year|annual|hour)(?:ly|s|es)?$|^days?$/;
const DAYS = /^(?:(?:mon|tues|wednes|thurs|fri|satur|sun)days?|january|february|march|april|june|july|august|september|october|november|december|today|tomorrow|daily|weekly|monthly|yearly|hourly|nightly|every|each|noon|midnight|mornings?|afternoons?|evenings?|nights?|weekends?|weekdays?)$/i;
const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)(?:[a-z]*)', UNIT = '(?:seconds?|minutes?|mins?|hours?|days?|weeks?|months?|quarters?|years?)', DD = '(?:0?[1-9]|[12]\\d|3[01])', MM = '(?:0?[1-9]|1[0-2])';
// Amounts first, by their sign or their unit: $19.95 is no 19th of anything. Then days, which must be real ones. Then the time of day.
const MONEY = /[$£€¥]\s?\d[\d.,]*(?:\s?[kKmM]\b)?|(?<![\d.,])\d[\d.,]*\s?(?:[%€£$¥]|(?:percent|usd|eur|gbp|chf|dollars?|euros?|pounds?|francs?|cents?)\b)/gi;
const DATE = new RegExp(`\\b\\d{4}-\\d{2}-\\d{2}\\b|(?<![\\d.,/])(?:${DD}([./])${MM}|${MM}([./])${DD})(?:\\1|\\2)(?:\\d{4}|\\d{2})\\b|\\b(?:on|by|until|till|from|since|before|after)\\s+(?:the\\s+)?${DD}(?:\\.${MM}\\.?|/${MM})(?![\\d.,/]|\\s*(?:%|${UNIT}))|\\b${MONTH}\\.?\\s+\\d{1,4}\\b(?![.,]\\d)|\\b\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH}\\b|\\b(?:in|since|until|till|by|during|year)\\s+(?:19|20)\\d{2}\\b(?![.,]\\d)|\\bq[1-4]\\b|\\b\\d+(?:st|nd|rd|th)\\b`, 'gi');
/** "19.12." may be a day, or an amount at the end of a sentence, and 2048 may be a year. Each counts as either. */
const DAYISH = new RegExp(`(?<![\\d.,/])(?:${DD}\\.${MM}\\.(?!\\d)|${DD}/${MM}(?![\\d/]))`), YEARISH = /(?<![\d.,])(?:19|20)\d{2}(?![.,]?\d)/;
const TIME = new RegExp(`\\b\\d{1,2}:\\d{2}\\b(?:\\s?[ap]\\.?m\\b)?|\\b\\d{1,2}\\s?[ap]\\.?m\\b|\\bat\\s+(?:[01]?\\d|2[0-4])(?::\\d{2})?\\b(?!\\s*${UNIT}|[.,]\\d)`, 'gi');
const SPAN = new RegExp(`\\b\\d+(?:[.,]\\d+)?[\\s-]*${UNIT}\\b`, 'gi'), NUMBER = /\d|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|twelve|hundred|thousand|half|none|no|unlimited)\b/i;
const WHO = /\bwho(?:m|se)?\b/i, WHEN = /\bwhen\b|\bwhat (?:time|day|date|hour)\b|\bwhich (?:week)?day\b|\bhow often\b/i, MUCH = /\bhow much\b/i, MANY = /\bhow many\b/i;
/** Names in what a version says, without days and months. The first word of a sentence is a capital anyway, and "May" is a name beside one. */
const named = (s: string, first: boolean) => s.split(/(?<=[.?!:])\s+|\n/).flatMap((p) => { const l: string[] = p.match(/[\p{L}\p{N}'’-]+/gu) ?? [], up = (w: string | undefined) => !!w && /^\p{Lu}\p{Ll}+/u.test(w) && !DAYS.test(w) && !/^may$/i.test(w); return l.filter((w, i) => (first || i > 0) && (up(w) || (/^May$/.test(w) && (up(l[i - 1]) || up(l[i + 1]))))); }).map(norm);
const namesIn = (f: Fact) => new Set([...named(f.statement, false), ...named(f.value ?? '', true), ...(does(f) ? [words(f.statement)[0]!] : [])]);
/** A sentence that begins with who does it: "Mira handles the 3 key accounts". Not "Copies run at 03:00", and not a word of its own subject. */
const does = (f: Fact) => /^\p{Lu}\p{Ll}+ (?:\p{Ll}+s|and|will|has|had)\b/u.test(f.statement) && !isStop(words(f.statement)[0]!) && !new Set(words(f.subject)).has(words(f.statement)[0]!);
/** Can this be the answer to what is asked? "Who" is no time and no amount, "when" is not a name or a price, and "how much" is a number that is not a time.
 * `strict`: only a line that somebody wrote made it fit, so it has to show the kind of thing that is asked for. Else it only must not be plainly another kind. */
export function canAnswer(q: string, f: Fact, strict = true, projects: Set<string> = new Set()): boolean {
  const v = f.value ?? f.statement, free = v.replace(MONEY, ' '), money = free !== v, less = free.replace(DATE, ' ').replace(TIME, ' '), rest = less.replace(SPAN, ' '), span = rest !== less, either = DAYISH.test(less), year = YEARISH.test(less), number = NUMBER.test(rest) && !(either && f.value !== null);
  const amount = money || /\d[.,]\d/.test(rest.replace(DAYISH, ' ')) || /^[^\p{L}]*\d[^\p{L}]*$/u.test(f.value === null ? '' : rest);
  const person = named(v, f.value !== null).some((w) => !projects.has(w)), time = f.due !== null || less !== free || either || year || (span && !(person && f.value !== null)) || words(v).some((w) => DAYS.test(w)) || /\bmay\b/.test(v) || (/\bMay\b/.test(v) && !person);
  if (WHO.test(q)) return person || !(time || money || /\d/.test(v)) || (!strict && f.value === null && does(f) && !projects.has(words(v)[0]!));
  if (WHEN.test(q)) return time || (!strict && !amount && !(person && f.value !== null) && !(f.value === null && does(f) && !/\b(?:after|before|once|when|until|upon|as soon)\b/i.test(v)));
  if (MANY.test(q)) return number || span || (!strict && !time && !person && !money);
  if (MUCH.test(q)) return number || span || money || /\bfree\b|\bnothing\b/i.test(v) || (!strict && !time && !person);
  return true;
}

/**
 * Words that change what a subject says: "price before launch" is not "price after launch", and "do not offer refunds"
 * is not "offer refunds". They stay in a subject's key and count in a question, though they are small words.
 */
export const QUALIFIERS = new Set('before after not no never without only unless except until till since during nor neither none against over under above below more less most least'.split(' '));
const EXCLUDES = new Set(['without', 'except', 'unless']);
/** "Don't", "can't" and "won't" are "not". */
const negated = (s: string) => s.replace(/\bcan[\u0027\u2019]?t\b/gi, 'can not').replace(/\bcannot\b/gi, 'can not').replace(/\bwon[\u0027\u2019]t\b/gi, 'will not').replace(/n[\u0027\u2019]t\b/gi, ' not');
/** The words of a question that qualify what it asks about. */
export const qualifiersOf = (q: string) => [...new Set(words(negated(q)).filter((w) => QUALIFIERS.has(w)))];
/**
 * Two subjects are one decision when they say the same thing about the same thing, synonyms, order and small words aside:
 * "Pro price" is "price of Pro". A qualifier or a "not" is never a small word here.
 */
export const keyOf = (subject: string) => [...new Set(words(negated(subject)).filter((w) => QUALIFIERS.has(w) || !isStop(w)).map(canon))].sort().join(' ') || norm(subject).trim();
/** The key a fact was stored under. A lesson has its own, so it never joins another by likeness. */
export const keyFor = (f: Fact) => (f as Fact & { key?: string }).key ?? keyOf(f.subject);
