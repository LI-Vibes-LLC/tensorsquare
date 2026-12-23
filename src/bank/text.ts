// Plain text helpers for search and answers. No model: everything here is rules a person can read.

const STOP = new Set(
  ('a an and are as at be been but by can could did do does doing for from had has have he her his how i if in into is it its ' +
    'just me my no not of on or our out over she so than that the their them then there these they this those to too ' +
    'up us was we were what when where which while who whom why will with would you your about after again all also any ' +
    'am because before being both each few further here more most much nor only other own same should some such very ' +
    'now ever tell know think said say says please let lets go get got make made want need using use used tbd ok yes').split(' '),
);
/** Words a question is made of but that say nothing about the subject. */
const QUESTION = new Set('current currently latest now today still value set agreed decided decision rule promise answer info information know'.split(' '));

/** Small, explicit synonyms so "what does Pro cost" meets "Pro price". Extend only with a test that needs it. */
const SYNONYMS: Record<string, string> = {
  cost: 'price', costs: 'price', pay: 'price', pays: 'price', paid: 'price', charge: 'price', charged: 'price', fee: 'price', fees: 'price', prices: 'price', priced: 'price', pricing: 'price',
  deadline: 'due', due: 'due', date: 'due',
  ships: 'ship', shipped: 'ship', shipping: 'ship', release: 'ship', released: 'ship', launch: 'ship', launches: 'ship',
  host: 'server', hosted: 'server', hosting: 'server', servers: 'server',
  port: 'port', ports: 'port',
  main: 'primary',
  customer: 'client', customers: 'client', clients: 'client',
};

export const norm = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
/** Lowercase word tokens, as FTS5's unicode61 tokenizer splits them. */
export const words = (s: string) => split(norm(s));
/** The same, of a text that went through `norm` already. */
export const split = (normed: string) => normed.match(/[\p{L}\p{N}]+/gu) ?? [];

/* Looking for forgotten words goes through every text there is. Cutting each into words, and joining every five of them again, costs ten times what reading it costs.
   So a text is read once, letter by letter, and each word and each run of words becomes a number. The numbers of what is looked for are known, and only where one of them turns up the words themselves are compared. */
const SKIP = 1, GAP = 2, HARD = 3, folded = new Uint16Array(65536);
/** What `norm` makes of one letter: that letter, nothing, a gap between words, or something that depends on what stands around it. */
function fold(c: number): number {
  const s = String.fromCharCode(c), n = norm(s), word = /[\p{L}\p{N}]/u;
  return (folded[c] = (c >= 0xd800 && c < 0xe000) || c === 0x3a3 ? HARD : n === '' ? SKIP : /\p{M}/u.test(n) ? HARD : !word.test(n) ? GAP : n.length === 1 && n.charCodeAt(0) > HARD ? n.charCodeAt(0) : HARD);
}
const add = (h: number, x: number) => Math.imul(h ^ x, 0x01000193), START = 0x811c9dc5 | 0, MOST = 8;
const numberOf = (word: string) => { let h = START; for (let i = 0; i < word.length; i++) h = add(h, word.charCodeAt(i)); return h; };
/** Says whether one of these runs of words stands in a text, the way `words` cuts it. A run has one to eight words, and they are given as `words` gives them, with one space between. */
export function runsIn(runs: Iterable<string>): (text: string) => boolean {
  const all = new Set(runs), known = new Map<number, Set<number>>(), near = new Uint8Array(65536);
  for (const run of all) {
    const w = run.split(' '), n = w.reduce((h, x) => add(h, numberOf(x)), START);
    if (!run || w.length > MOST) throw new Error('A run has one to eight words.');
    if (!known.has(w.length)) known.set(w.length, new Set());
    known.get(w.length)!.add(n);
    near[n & 0xffff] = 1;
  }
  const sizes = [...known.keys()], sets = [...known.values()], last = new Int32Array(MOST), from = new Int32Array(MOST);
  const whole = (text: string) => { const w = words(text); return w.some((_, i) => sizes.some((n) => i + n <= w.length && all.has(w.slice(i, i + n).join(' ')))); };
  return (text) => {
    if (!sizes.length) return false;
    let h = START, n = 0, at = -1;
    for (let i = 0, end = text.length; i <= end; i++) {
      const c = i < end ? text.charCodeAt(i) : 32, f = folded[c] || fold(c);
      if (f > HARD) {
        if (at < 0) at = i;
        h = add(h, f);
      } else if (f === GAP) {
        if (at < 0) continue;
        last[n & (MOST - 1)] = h;
        from[n & (MOST - 1)] = at;
        n++;
        h = START;
        at = -1;
        for (let s = 0; s < sizes.length; s++) {
          const size = sizes[s]!;
          if (n < size) continue;
          let r = START;
          for (let k = n - size; k < n; k++) r = add(r, last[k & (MOST - 1)]!);
          if (near[r & 0xffff] && sets[s]!.has(r)) return all.has(words(text.slice(from[(n - size) & (MOST - 1)], i)).join(' ')) || whole(text);
        }
      } else if (f === HARD) return whole(text);
    }
    return false;
  };
}
/** Numbers for runs of the words that stand between spaces, each worked out from the one before it. Two runs that count as the same (`norm`) have the same number, also when one of them stands in quotes or brackets, or ends in another way.
 * Null for a run with something in it that is a space only after `norm`: then nobody can say which word is which. */
export function rolling(parts: string[]): (from: number, count: number) => number | null {
  const BASE = 0x01000193, all = new Int32Array(parts.length + 1), power = new Int32Array(parts.length + 1).fill(1), odd = new Int32Array(parts.length + 1), as = parts.map(norm), own = as.map(numberOf);
  for (let i = 0; i < parts.length; i++) {
    all[i + 1] = Math.imul(all[i]!, BASE) + own[i]!;
    power[i + 1] = Math.imul(power[i]!, BASE);
    odd[i + 1] = odd[i]! + +(!as[i] || /\s/.test(as[i]!));
  }
  const first = as.map((x) => numberOf(x.replace(/^[“"'(\[]+/, ''))), last = as.map((x) => numberOf(x.replace(/[”"')\],;:.!?…]+$/, '')));
  return (from, count) => {
    const to = from + count;
    return odd[to]! > odd[from]! ? null : (all[to]! - Math.imul(all[from]!, power[count]!) + Math.imul(first[from]! - own[from]!, power[count - 1]!) + last[to - 1]! - own[to - 1]!) >>> 0;
  };
}
export const canon = (w: string) => SYNONYMS[w] ?? w;
export const isStop = (w: string) => STOP.has(w) || QUESTION.has(w);

export interface Term {
  /** The literal as typed (for exact checks), or a single lowercase word. */
  text: string;
  /** Its word tokens, for the FTS5 phrase query. */
  tokens: string[];
  /** exact: an amount, path, identifier, quoted phrase or name. Exact terms must all be present for a confident answer. */
  exact: boolean;
}

const SPECIAL = /[$£€]\s?\d[\d,]*(?:\.\d+)?[kKmM]?\b|\b\d[\d,]*(?:\.\d+)?\s?(?:%|usd|eur|gbp|ms|gb|mb|kb)\b|(?:[A-Za-z0-9_.~-]*[/\\])+[A-Za-z0-9_.-]+|\b[A-Za-z0-9]+(?:[._:][A-Za-z0-9]+)+\b|\b(?=[A-Za-z0-9-]*\d)[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+\b|\b[A-Za-z]+\d+[A-Za-z0-9]*\b|\b\d{2,}\b/g;

/** Split a query into exact terms (kept whole) and plain words. Stop words and question words are dropped. */
export function parseQuery(q: string): Term[] {
  const out: Term[] = [];
  const seen = new Set<string>();
  const add = (t: Term) => {
    const k = (t.exact ? 'x:' : 'w:') + norm(t.text);
    if (!seen.has(k) && t.tokens.length) seen.add(k), out.push(t);
  };
  let rest = q.replace(/"([^"]{2,200})"/g, (_m, p: string) => (add({ text: p, tokens: words(p), exact: true }), ' '));
  rest = rest.replace(SPECIAL, (m) => {
    const lit = m.replace(/^[$£€]\s/, (c) => c.trim());
    add({ text: lit, tokens: words(lit), exact: true });
    return ' ';
  });
  // Capitalised words that are not the first word of a sentence are names (Pro, Hallam, Fly).
  const parts = rest.split(/(?<=[.?!:])\s+|\n/);
  for (const part of parts) {
    const toks = part.match(/[\p{L}\p{N}']+/gu) ?? [];
    toks.forEach((raw, i) => {
      const w = norm(raw.replace(/'s$/, '').replace(/'/g, ''));
      if (!w || isStop(w)) return;
      const name = i > 0 && /^\p{Lu}/u.test(raw) && w.length > 1;
      add({ text: w, tokens: [w], exact: name });
    });
  }
  return out;
}

/** Damerau-free edit distance, stopped early once past max. */
export function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      best = Math.min(best, cur[j]!);
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length]!;
}
/** How far a misspelling may be from the word it means. Short words must match exactly. */
export const nearLimit = (w: string) => (w.length >= 7 ? 2 : w.length >= 4 ? 1 : 0);
export const trigrams = (w: string) => {
  const out = new Set<string>();
  for (let i = 0; i + 3 <= w.length; i++) out.add(w.slice(i, i + 3));
  return [...out];
};

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH_RE = new RegExp(`\\b(?:in|during|back in|as of)\\s+(?:early\\s+|mid\\s+|late\\s+)?(${MONTHS.map((m) => `${m}|${m.slice(0, 3)}`).join('|')})\\b\\.?(?:\\s+(\\d{4}))?`, 'i');
const DAY_RE = /\b(?:on|as of|by)\s+(\d{4})-(\d{2})-(\d{2})\b/i;

/**
 * A point in time named in a question ("in October", "as of 2026-10-15"), and the question without it.
 * A month means its last moment. A month with no year means its most recent past occurrence.
 */
export function timeIn(q: string, now: number, zone = 'UTC'): { asOf: number | null; rest: string } {
  const d = DAY_RE.exec(q);
  if (d) return { asOf: endOfDay(+d[1]!, +d[2]!, +d[3]!, zone), rest: q.replace(d[0], ' ') };
  const m = MONTH_RE.exec(q);
  if (!m) return { asOf: null, rest: q };
  const mi = MONTHS.findIndex((x) => x.startsWith(m[1]!.toLowerCase().slice(0, 3)));
  const [ty, tm] = dayIn(now, zone).split('-').map(Number) as [number, number];
  let year = m[2] ? +m[2] : ty;
  if (!m[2] && mi > tm - 1) year--;
  // The last moment of the month's last day, on the owner's clock.
  return { asOf: endOfDay(year, mi + 1, new Date(Date.UTC(year, mi + 1, 0)).getUTCDate(), zone), rest: q.replace(m[0], ' ') };
}

/** Making one of these costs more than using it a hundred times, and an answer names many days. */
const formats = new Map<string, Intl.DateTimeFormat>();
export function format(locale: string, o: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const k = locale + JSON.stringify(o);
  let f = formats.get(k);
  if (!f) {
    if (formats.size > 40) formats.clear();
    formats.set(k, (f = new Intl.DateTimeFormat(locale, o)));
  }
  return f;
}
/** A day as the owner's calendar shows it: "14 Mar 2027". */
export const day = (t: number, zone = 'UTC') => format('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: zone }).format(t);
/** The same day as 2027-03-14. */
export const dayIn = (t: number, zone = 'UTC') => {
  const p = Object.fromEntries(format('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(t).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
};
/** The last moment of a calendar day on the owner's clock, whatever the clock change that day. */
export function endOfDay(y: number, m: number, d: number, zone = 'UTC'): number {
  // Midnight that starts the next day there: start from UTC midnight and move by the zone's offset until the clock agrees.
  const next = new Date(Date.UTC(y, m - 1, d + 1)), want = Date.UTC(next.getUTCFullYear(), next.getUTCMonth(), next.getUTCDate());
  let t = want;
  for (let i = 0; i < 4; i++) {
    const p = Object.fromEntries(format('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(t).map((x) => [x.type, x.value]));
    const shown = Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!);
    if (shown === want) break;
    t += want - shown;
  }
  return t - 1;
}

/** Every passage but the last is at least this long (test/bank-store.test.ts): two fifths of 700, and one. */
export const LEAST = 281;
/** Cut text into passages of about `size` characters at paragraph, then sentence, then word boundaries. No overlap. */
export function passages(text: string, size = 700): { start: number; text: string }[] {
  const out: { start: number; text: string }[] = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i]!)) i++;
    if (i >= text.length) break;
    let end = Math.min(text.length, i + size);
    if (end < text.length) {
      const window = text.slice(i, end);
      const cut = [window.lastIndexOf('\n\n'), window.search(/[.!?]\s[^.!?]*$/), window.lastIndexOf('\n'), window.lastIndexOf(' ')].find((c) => c > size * 0.4);
      if (cut !== undefined) end = i + cut + 1;
    }
    out.push({ start: i, text: text.slice(i, end).trimEnd() });
    i = end;
  }
  return out;
}

/** Case, accents, curly quotes and runs of spaces do not count when comparing words. */
export const flatten = (s: string) => norm(s).replace(/[\u2018\u2019\u201a\u201b\u2032]/g, "'").replace(/[\u201c\u201d\u201e\u201f\u2033]/g, '"').replace(/\s+/g, ' ').trim();
const WORD = /[\p{L}\p{N}]/u;
const DIGIT = /\p{N}/u;

/**
 * Is the quote in the text letter for letter, starting and ending on whole words and whole numbers?
 * "14" is not in "1400", "14.5", "1,400" or "v14". "$14" is in "for $14.".
 */
export function holds(text: string, quote: string): boolean {
  const t = flatten(typeof text === 'string' ? text : ''), q = flatten(typeof quote === 'string' ? quote : '');
  if (!q) return false;
  const first = q[0]!, last = q[q.length - 1]!;
  for (let i = t.indexOf(q); i >= 0; i = t.indexOf(q, i + 1)) {
    const before = t[i - 1] ?? '', after = t[i + q.length] ?? '';
    if (WORD.test(first) && WORD.test(before)) continue;
    if (WORD.test(last) && WORD.test(after)) continue;
    // A number does not start or end inside a longer one: 1,400 and 14.5 hold no "400" or "14".
    if (DIGIT.test(first) && /[.,]/.test(before) && DIGIT.test(t[i - 2] ?? '')) continue;
    if (DIGIT.test(last) && /[.,]/.test(after) && DIGIT.test(t[i + q.length + 1] ?? '')) continue;
    return true;
  }
  return false;
}

/** Only a number, or a number with signs and units like $ % : . , (for example "$14", "14%", "1,400"). Never proof of a claim on its own. */
export const onlyNumber = (quote: string) => /^[^\p{L}]*$/u.test(flatten(quote)) && DIGIT.test(quote);
