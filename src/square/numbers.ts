// Every number a reader would take as a fact, in one written form, so "10k", "10,000" and "ten thousand" are the same and "$24" is not "24%".
import { memo } from '../core/memo.ts';

const UNITS: Record<string, number> = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
const TEENS: Record<string, number> = { ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
const TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const TIMES: Record<string, number> = { dozen: 12, hundred: 100, thousand: 1e3, million: 1e6, billion: 1e9, k: 1e3, m: 1e6, bn: 1e9, b: 1e9 };
const alt = (o: object) => Object.keys(o).join('|');
const SMALL = `(?:(?:${alt(TENS)})(?:[- ](?:${alt(UNITS)}))?|${alt(TEENS)}|${alt(UNITS)})`;
/** "twelve thousand", "a hundred and five", "half a million", "ninety". For zero to nine alone, see `claims`. */
const WORDS = new RegExp(`\\b(?:(half) an? |(an?) )?((?:${SMALL})(?:(?: and)? ${SMALL})*)?((?:[- ]?(?:dozen|hundred|thousand|million|billion)(?: and)?(?: ${SMALL})?)*)\\b`, 'g');
const VAGUE = /\b(dozens|hundreds|thousands|millions|billions|doubled|tripled|quadrupled|halved|twice(?= (?:as|the)\b))\b/g;
/** What people count when they report how it went: money, a share, a time, customers. One word may stand between. */
const NOUNS = String.raw`dollars?|euros?|pounds?|bucks|cents?|percent|per cent|times|out of|seconds?|minutes?|hours?|days?|weeks?|months?|years?|customers?|users?|clients?|people|followers?|subscribers?|members?|sales?|orders?|payments?|refunds?|sign-?ups?|downloads?|installs?|stars|views|likes|replies|reposts|votes?|requests?|emails?|calls|meetings?|bugs?|errors?|crash(?:es)?|failures?|tests?|files?|pages?|lines|commits?|releases?|features?|agents?|bots?|tasks?|cases|receipts|invoices?|teams?|compan(?:y|ies)|countries|points?|units|copies|kilometers?|kilometres?|miles|meters?|metres?|kilos?|grams?`;
const COUNTED = new RegExp(`^(?:[ -](?:[a-z]+[ -])?)(?:${NOUNS})\\b`), NOUN = new RegExp(`^[^.,;:!?()\\n]*?\\b(${NOUNS})\\b`);
/** "One" is mostly not a number. It is one when it counts people or business, or stands after a word that counts. */
const ONE = /^[ -](?:[a-z]+[ -])?(?:customer|client|user|subscriber|follower|member|sign-?up|download|install|order|refund|hire|investor|lead)\b/;
const ONE_OF = /\b(?:got|won|signed|sold|lost|earned|gained|refunded|landed|closed|only|just|exactly) $/, NOT_ONE = /^ (?:thing|day|time|more|of|way|place|reason|question|small|single|last|word|second)\b/;
/** Phrases in which "two" to "nine" count nothing: a label, a saying, or a word back to things named before. */
const LABEL = /\b(?:step|part|episode|chapter|option|number|rule|question|tip|lesson|take|act|scene|phase|high|cloud|ground|inbox|one or|my(?= two cents)) $/, BACK = /\b(?:the|these|those|either|other|between) $/, CUT = /\b(?:in|into|from|to|by|of) $/, PAIRED = /^-(?:way|factor|step|sided|faced|fold|part|letter|handed)\b/;
/** Is this small number a claim? Two to nine are, unless the phrase says otherwise. A wrong yes costs one look, a wrong no goes out in public. */
function claims(word: string, before: string, after: string): boolean {
  if (dress('1', '', after) !== '1') return true;
  if (word === 'one') return ONE.test(after) || (ONE_OF.test(before) && /^ [a-z]/.test(after) && !NOT_ONE.test(after)) || (/\b(?:in|took|takes|within|under|about|after|for) $/.test(before) && /^ (?:hour|minute|week|month|year)\b/.test(after));
  if (LABEL.test(before) || PAIRED.test(after) || (word === 'two' && /\bmy $/.test(before) && /^ cents\b/.test(after))) return false;
  if (BACK.test(before)) return COUNTED.test(after);
  return !(CUT.test(before) && /^\s*(?:[.,;:!?)]|$)/.test(after)) && !(word === 'zero' && /\bfrom $/.test(before));
}

const plain = (n: number) => String(Math.round(n * 1e6) / 1e6);
function small(t: string): number {
  return t.split(/[- ]| and /).reduce((n, w) => n + (UNITS[w] ?? TEENS[w] ?? TENS[w] ?? 0), 0);
}
function spelled(half: string | undefined, head: string | undefined, tail: string): number | null {
  if (!tail && (!head || head in UNITS)) return null;
  let total = 0, part = head ? small(head) : half ? 0.5 : 1;
  for (const w of tail.trim().split(/[- ]+/).filter((x) => x && x !== 'and')) {
    if (w === 'hundred' || w === 'dozen') part = (part || 1) * TIMES[w]!;
    else if (w in TIMES) (total += (part || 1) * TIMES[w]!), (part = 0);
    else part += UNITS[w] ?? TEENS[w] ?? TENS[w] ?? 0;
  }
  return total + part;
}

const MONEY: Record<string, string> = { dollars: '$', dollar: '$', usd: '$', us$: '$', bucks: '$', euro: '€', euros: '€', eur: '€', pounds: '£', gbp: '£', quid: '£', yen: '¥', jpy: '¥', rupees: '₹', inr: '₹' };
const CODES = 'usd|eur|gbp|jpy|inr|cny|chf|cad|aud|nzd|sgd|hkd|sek|nok|dkk|pln|brl|mxn|zar|krw|ils|aed', COIN = `(?:(?:us|a|au|c|ca|nz|hk|s|r)?\\p{Sc}|\\b(?:${CODES})\\s?)`;
const PAID_IN = new RegExp(`(${COIN})$`, 'u'), PAID = new RegExp(`^\\s?(\\p{Sc}(?!\\d)|(?:${CODES}|dollars?|bucks|euros?|pounds|quid|yen|rupees)\\b)`, 'u'), MINUS = /(?:(?:^|[^\p{L}\p{N}\s]|(?<!\d)\s)[-\u2010-\u2013\u2212]|\b(?:minus|negative) )$/u;
/** Marks what kind of number it is: money, percent, times, rank, or plain, and whether it is below zero. */
const dress = (n: string, before: string, after: string) => {
  const inner = /[-\u2010-\u2013\u2212]$/.test(before) && PAID_IN.test(before.slice(0, -1)), b = inner ? before.slice(0, -1) : before; // $-5
  const coin = PAID_IN.exec(b)?.[1], name = (coin ?? PAID.exec(after)?.[1] ?? '').trim(), money = MONEY[name] ?? name, sign = inner || MINUS.test(coin ? b.slice(0, -coin.length) : b) ? '-' : '';
  if (money) return `${sign}${money}${n}`;
  if (/^\s?(%|percent\b|per cent\b)/.test(after)) return `${sign}${n}%`;
  if (/^\s?x\b/.test(after)) return `${sign}${n}x`;
  return before.endsWith('#') ? `#${n}` : `${sign}${n}`;
};

interface Found { n: string; at: number; end: number }
const DIGITS = new RegExp(`(?:(?<![\\p{L}\\p{N}_@]|\\d\\.)(?<![a-z]-(?=\\d+\\b))|(?<=\\b(?:${CODES})))(\\d[\\d,]*(?:\\.\\d+)?)(?:\\s?(hundred|thousand|million|billion|dozen)\\b|(k|m|bn|b)\\b)?`, 'gu');
const NAMES = new RegExp(`(?<![\\p{L}\\p{N}_])([a-z]+-\\d[\\d.]*\\d|[a-z]+-\\d|(?!(?:${CODES})\\d)[a-z]+\\d{3,})(?!\\w)`, 'gu');
/** One line, or a whole text, already in its plain form. `end` is where the number stops. `every`: small numbers in words count however they are used, for reading what a source says. */
function scan(s: string, every = false): Found[] {
  const out: Found[] = [], add = (n: string, at: number, end: number) => out.push({ n, at, end });
  for (const m of s.matchAll(DIGITS)) {
    const at = m.index!, end = at + m[0].length, before = s.slice(Math.max(0, at - 14), at), after = s.slice(end, end + 12);
    if (before.endsWith('#') && /^[a-z]/.test(after)) continue; // a hashtag
    add(dress(plain(Number(m[1]!.replace(/,/g, '')) * (TIMES[m[2] ?? m[3] ?? ''] ?? 1)), before, after), at, end);
  }
  // Names such as GPT-5 or B-77 keep their number, as part of the name. So does a word with a long number stuck to it.
  for (const m of s.matchAll(NAMES)) add(m[1]!, m.index!, m.index! + m[0].length);
  for (const m of s.matchAll(/\p{Nd}+/gu)) if (/[^0-9]/.test(m[0])) add(m[0], m.index!, m.index! + m[0].length); // digits of another script
  for (const m of s.matchAll(WORDS)) {
    if (!m[3] && (!m[4] || /\d\s?$/.test(s.slice(0, m.index).slice(-3)))) continue; // "3 million" was read above
    const end = m.index! + m[0].length, after = s.slice(end, end + 12);
    let n = spelled(m[1], m[3], m[4] ?? '');
    if (n === null && m[3]! in UNITS && (every || claims(m[3]!, s.slice(Math.max(0, m.index! - 24), m.index), s.slice(end, end + 40)))) n = UNITS[m[3]!]!;
    if (n !== null) add(dress(plain(n), s.slice(Math.max(0, m.index! - 14), m.index), after), m.index!, end);
  }
  for (const m of s.matchAll(VAGUE)) add(m[1]!, m.index!, m.index! + m[0].length);
  return out;
}
/** The text as numbers are read in it, line for line. Full-width and raised digits are digits. A link is not a claim. */
function readable(text: string): string[] {
  const lines = text.normalize('NFKC').toLowerCase().replace(/https?:\/\/\S+/g, ' ').replace(/(\d)[\u00a0\u202f](?=\d{3}\b)/g, '$1').replace(/\b24\/7\b/g, ' ').split('\n');
  const mark = (l: string | undefined) => Number(/^\s*(\d{1,2})[.)]\s/.exec(l ?? '')?.[1] ?? NaN), marks = new Set(lines.map(mark));
  // "1." starts a list only when its neighbour is there too. "1200. That is how many" is a claim.
  return lines.map((l) => (marks.has(mark(l) - 1) || marks.has(mark(l) + 1) ? l.replace(/^\s*\d{1,2}[.)]\s/, '') : l));
}
export function numbersIn(text: string, every = false): string[] {
  return [...new Set(scan(readable(text).join('\n'), every).map((x) => x.n))];
}

/* ---- what a number is about ---- */
const STOP = new Set('the and for with from that this these those its it is was were are been being has have had did does not but you your our ours their them they his her she him who whom what when where which while there here then than thus also just only all any each every some many much more most less least few got get gets getting out off over under again about into onto after before until because very still even now today yesterday tonight new old good bad big small other another same first last next total around almost nearly will would can could should may might must make made like one two three four five six seven eight nine zero ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety dozen hundred thousand million billion half'.split(' '));
const stem = (w: string) => w.replace(/['\u2019]s$/, '').replace(/ies$/, 'y').replace(/(?:ing|ed|es|(?<!s)s|e)$/, '');
/** Units say how a number is measured, not what it is about. They tie two sentences together only when one of them says nothing else. */
const MEASURES = new Set(['second', 'seconds', 'millisecond', 'minute', 'hour', 'day', 'week', 'month', 'year', 'percent', 'cent', 'dollar', 'euro', 'pound', 'time', 'buck'].map(stem));
const tokens = (s: string) => [...s.replace(/(\d)\s?(?:s|secs?)\b/g, '$1 seconds').replace(/(\d)\s?ms\b/g, '$1 milliseconds').replace(/(\d)\s?mins?\b/g, '$1 minutes').replace(/(\d)\s?(?:h|hrs?)\b/g, '$1 hours').matchAll(/\p{L}[\p{L}'\u2019]*/gu)].map((m) => m[0]).filter((w) => w.length > 2 && !STOP.has(w)).map(stem);
const gist = (s: string) => {
  const t = tokens(s);
  return { strong: new Set(t.filter((w) => !MEASURES.has(w))), weak: new Set(t.filter((w) => MEASURES.has(w))) };
};
const meet = (a: Set<string>, b: Set<string>) => [...a].some((x) => b.has(x));
/** The next few words after a number, up to a stop: what it counts. */
const counts = (s: string, n: string) => new Set(scan(s, true).filter((x) => x.n === n).flatMap((x) => tokens(`0${s.slice(x.end, x.end + 48).split(/[.,;:!?()\n]/)[0]}`).slice(0, 2)));
/** The first thing people count that is named right after a number: "customers" in "1400 paying customers". */
const noun = (s: string, n: string) => scan(s, true).filter((x) => x.n === n).map((x) => NOUN.exec(s.slice(x.end, x.end + 40).split(' ').slice(0, 5).join(' '))?.[1]).filter((x) => x !== undefined).map(stem);
/** Do two sentences with the same number in them talk about the same thing? "1400 requests" says nothing about "1400 customers". */
const apart = (a: string, b: string, n: string) => {
  const i = counts(a, n), j = counts(b, n), u = noun(a, n), v = noun(b, n);
  if (u.length && v.length && !u.some((x) => v.includes(x))) return true;
  return !!i.size && !!j.size && !meet(i, j);
};
function alike(a: string, b: string, n: string): boolean {
  if (apart(a, b, n)) return false;
  const x = gist(a), y = gist(b), i = counts(a, n), j = counts(b, n);
  if (meet(x.strong, y.strong)) return true;
  return (!x.strong.size || !y.strong.size) && (meet(x.weak, y.weak) || meet(i, j));
}

/* ---- what happened to it ---- */
/** Words that turn a sentence around. This knows words, not meaning: it catches "sold" against "refunded", never every way to be wrong. */
const SAYS = {
  gain: /\b(?:gain(?:ed|s|ing)?|w[io]ns?|winning|add(?:ed|s|ing)?|signed|sign(?:ing)?[ -]?ups?|join(?:ed|s|ing)?|subscribed|sold|sells?|selling|sales?|bought|earn(?:ed|s|ing)?)\b/,
  loss: /\b(?:los[et]s?|losing|loss(?:es)?|churn(?:ed)?|cancel(?:s|l?ed|lations?)?|unsubscribed|quit|left)\b/,
  refund: /\b(?:refund(?:ed|s|ing)?|returned|chargebacks?|(?:gave|paid|given) back|credited)\b/,
  spent: /\b(?:spen[dt]s?|spending|costs?|owed?)\b/,
  up: /\b(?:up|rose|ris(?:es|en|ing)|grew|grow(?:s|n|ing)?|increas(?:e[ds]?|ing)|higher|climbed|more)\b/,
  down: /\b(?:down|fell|fall(?:s|en|ing)?|drop(?:s|ped|ping)?|decreas(?:e[ds]?|ing)|lower(?:ed)?|fewer|less|shr[aiu]nk|cut|reduc(?:e[ds]?|ing)|declin(?:e[ds]?|ing))\b/,
  faster: /\b(?:faster|quicker|sped)\b/, slower: /\b(?:slower|slowed)\b/,
  pass: /\b(?:pass(?:ed|es|ing)?|succeed(?:ed|s)?|green)\b/,
  fail: /\b(?:fail(?:ed|s|ing|ures?)?|broken?|crash(?:ed|es|ing)?|errors?|rejected|red)\b/,
  fix: /\b(?:fix(?:ed|es|ing)?|solved|resolved|repaired)\b/,
  not: /\b(?:not|no|never|none|nobody|nothing|without|cannot|hardly|barely)\b|n['\u2019]t\b/,
  hoped: /\b(?:will|would|could|might|plan(?:s|ned|ning)?|hop(?:e[ds]?|ing)|goals?|aim(?:s|ed|ing)?|targets?|expect(?:s|ed|ing)?|wants?|wanted|estimat(?:e[ds]?|ing)|going to|should)\b/,
} as const;
type Says = keyof typeof SAYS;
/** Said to the reader, it must be in the source. Said in the source, the reader must hear it too. Of these two, never one for the other. */
const NEEDS: Says[] = ['gain', 'loss', 'refund', 'pass', 'fail', 'fix', 'not'], OWES: Says[] = ['loss', 'refund', 'fail', 'not', 'hoped'], FLIPS: [Says, Says][] = [['up', 'down'], ['faster', 'slower'], ['gain', 'spent']];
/** Per what, by when, in which unit, and whether it is a limit. The same figure per year and per month, or last year and today, is not the same claim. */
const PER = /(?:\b(?:per|each|every|an?)\s|\/\s?)(second|sec|minute|min|hour|hr|h|day|week|month|mo|quarter|year|yr|annum)\b(?! ago)|\b(hourly|daily|weekly|monthly|quarterly|yearly|annual(?:ly)?|mrr|arr)\b|(?:\bper\s|\/)([a-z]{3,})/g;
const PERS: Record<string, string> = { sec: 'second', min: 'minute', hr: 'hour', h: 'hour', mo: 'month', yr: 'year', annum: 'year', hourly: 'hour', daily: 'day', weekly: 'week', monthly: 'month', mrr: 'month', quarterly: 'quarter', yearly: 'year', annual: 'year', annually: 'year', arr: 'year' };
const per = (s: string) => new Set([...s.matchAll(PER)].map((m) => { const w = m[1] ?? m[2] ?? m[3]!; return PERS[w] ?? stem(w); }).filter((w) => !/^(?:cent|percent)$/.test(w)));
const FRESH = /\b(today|tonight|yesterday|last night|this (?:morning|afternoon|evening|week))\b/g;
const PERIOD = /\b((?:last|past|previous|next|coming|this) (?:month|quarter|year|spring|summer|autumn|fall|winter|decade)|(?:last|past|previous|next|coming) (?:week|weekend)|(?:last |next |this |on )?(?:mon|tues|wednes|thurs|fri|satur|sun)day|january|february|(?:in|since|by|until|during|of|last|this|next) (?:march|may)|april|june|july|august|september|october|november|december|q[1-4]|(?:in|since|by|until|during|of|from) (?:19|20)\d\d|an? (?:week|month|quarter|year) ago|all time|ever)\b/g;
const found = (s: string, r: RegExp) => new Set([...s.matchAll(r)].map((m) => m[1]!.replace(/^(?:in|on|since|by|until|during|of|from|past|previous) /, (w) => (/^(?:past|previous)/.test(w) ? 'last ' : ''))));
const same = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every((x) => b.has(x));
const UNIT: Record<string, string> = Object.fromEntries('ms millisecond milliseconds msec|s sec secs second seconds|min mins minute minutes|h hr hrs hour hours|day days|week weeks|month months|year years yr yrs|kb kilobyte kilobytes|mb megabyte megabytes|gb gigabyte gigabytes|tb terabyte terabytes|kg kilo kilos|g gram grams|lb lbs|km kilometer kilometers kilometre kilometres|mi mile miles|cm|mm|ft feet|px pixels|fps|mph|kmh|cent cents|point points'.split('|').flatMap((l) => l.split(' ').map((w) => [w, l.split(' ')[0]!])));
const units = (s: string, n: string) => scan(s, true).filter((x) => x.n === n).map((x) => UNIT[/^[\s-]?([a-z]+)/.exec(s.slice(x.end, x.end + 16))?.[1] ?? '']).filter((x) => x !== undefined);
const UNDER = /\b(?:almost|nearly|close to|under|below|less than|fewer than|up to|at most|not even|barely|hardly)\s\S?$/, OVER = /\b(?:over|more than|above|at least|exceed(?:ed|s|ing)?|past)\s\S?$/;
const bound = (s: string, n: string, r: RegExp) => scan(s, true).some((x) => x.n === n && r.test(s.slice(Math.max(0, x.at - 24), x.at)));
function measured(claim: string, a: string, quote: string, b: string, n: string): boolean {
  if (!same(per(a), per(b))) return false;
  const u = units(a, n), v = units(b, n), all = new Set([...quote.matchAll(/[a-z]+/g)].map((m) => UNIT[m[0]]));
  if (v.length ? u.some((x) => !v.includes(x)) : u.some((x) => !all.has(x))) return false;
  if (bound(a, n, UNDER) !== bound(b, n, UNDER) || (bound(a, n, OVER) && !bound(b, n, OVER))) return false;
  // A period in the source goes with the number. A period in the sentence must be in the source. "Today" may be added only to words that name no other time.
  const near = found(b, PERIOD), far = near.size ? near : found(quote, PERIOD), said = found(a, PERIOD), now = found(a, FRESH), then = found(b, FRESH), was = then.size ? then : found(quote, FRESH);
  return [...said].every((x) => far.has(x)) && [...near].every((x) => said.has(x)) && (!now.size || (!far.size && [...now].every((x) => !was.size || was.has(x))));
}
/** The part of a text about one number. A part with no number of its own belongs to the one before it: "14 were sold and later refunded". */
function about(s: string, n: string): string {
  const parts: { t: string; has: boolean; hit: boolean }[] = [];
  for (const t of s.split(/[.!?;:()]+\s+|\s+(?:but|and|while|because|whereas|although|though)\s+|,\s+(?=(?:so|which|who|then|we|i|it|they|he|she|the|my|our|your|an?|\d[\d.,]*)\b)/)) {
    const found = scan(t, true), last = parts.at(-1);
    if (!found.length && last?.has) last.t += ` ${t}`;
    else parts.push({ t, has: found.length > 0, hit: found.some((x) => x.n === n) });
  }
  return parts.filter((p) => p.hit).map((p) => p.t).join(' ') || s;
}
function agrees(shown: string, quote: string, n: string): boolean {
  const a = about(shown, n), b = about(quote, n), has = (t: string, k: Says) => SAYS[k].test(t);
  return measured(shown, a, quote, b, n) && NEEDS.every((k) => !has(a, k) || has(b, k)) && OWES.every((k) => !has(b, k) || has(a, k)) && FLIPS.every(([x, y]) => !(has(a, x) && !has(a, y) && has(b, y) && !has(b, x)) && !(has(a, y) && !has(a, x) && has(b, x) && !has(b, y)))
    && !(/^[$€£]/.test(n) && has(b, 'spent') && !has(a, 'spent'));
}

/** A few words with no stop after them, as on a drawing: they belong with the ones above and below. */
const label = (l: string) => !/[.!?:;,]\s*$/.test(l) && l.trim().split(/\s+/).length <= 5;
/** Every number with the sentence it stands in. One alone on its line, or on a label, is read with the lines around it. */
function numbersAt(text: string): { n: string; where: string; near: string; shown: string }[] {
  const lines = readable(text), raw = text.split('\n'), split = (l: string) => l.split(/(?<=[.!?])\s+/), out: { n: string; where: string; near: string; shown: string }[] = [];
  const near = (i: number, step: number) => {
    for (let k = i + step; k >= 0 && k < lines.length; k += step) if (lines[k]!.trim()) return k;
    return -1;
  };
  lines.forEach((l, i) => {
    const parts = split(l), own = split(raw[i] ?? '');
    parts.forEach((p, k) => {
      const g = gist(p), alone = !g.strong.size && !g.weak.size, short = parts.length === 1 && label(p), around = lines.length > 1 && (alone || short) ? [-1, 1].map((step) => near(i, step)).map((j) => (j >= 0 && (alone || label(lines[j]!)) ? j : -1)) : [-1, -1];
      const put = (own: string, from: string[]) => {
        const [a, b] = around.map((j) => (j < 0 ? '' : from[j]!.trim())) as [string, string];
        // Read as a sentence, a number alone comes after its labels, unless the next line is its unit.
        const list = from === lines && alone && !UNIT[/^[a-z]+/.exec(b)?.[0] ?? ''] ? [a, b, own.trim()] : [a, own.trim(), b];
        return list.filter(Boolean).join(from === lines ? ' ' : ' / ');
      };
      // What the owner is shown, and vouches for, holds the words that say what the number is.
      for (const f of scan(p)) out.push({ n: f.n, where: alone ? put(p, lines) : p, near: put(p, lines), shown: put(own.length === parts.length ? own[k]! : p, raw.length === lines.length ? raw : lines) });
    });
  });
  // One that is only a number across a line break is still a number.
  const seen = new Set(out.map((x) => x.n));
  for (const n of numbersIn(text)) if (!seen.has(n)) {
    const i = lines.findIndex((l, k) => k + 1 < lines.length && numbersIn(`${l}\n${lines[k + 1]}`).includes(n));
    const where = i < 0 ? lines.join(' ') : `${lines[i]} ${lines[i + 1]}`;
    out.push({ n, where, near: where, shown: i < 0 ? raw.join(' / ') : `${raw[i]!.trim()} / ${raw[i + 1]!.trim()}` });
  }
  return out;
}

export interface Backing { claim: string; quote: string; ok: boolean; ref?: string }
/** Numbers with nothing behind them. A source counts when it names the number both in its claim and in the words quoted for it, those words are about the same thing as the sentence the reader sees, and nothing in them turns it around. */
export const uncovered = (text: string, sources: Backing[]): { n: string; shown: string }[] => told([text, sources.map((x) => [x.ok, x.ref === 'owner', x.claim, x.quote])], () => bare(text, sources)).map((x) => ({ ...x }));
/** Every look at the page asks this of every draft, and most drafts are as they were. */
const told = memo<{ n: string; shown: string }[]>();
function bare(text: string, sources: Backing[]): { n: string; shown: string }[] {
  const plainly = (s: string) => readable(s).join(' ').replace(/\s+/g, ' ').trim(), good = sources.filter((x) => x.ok).map((x) => ({ owner: x.ref === 'owner', claim: plainly(x.claim), quote: plainly(x.quote), in: new Set(numbersIn(x.claim, true)), said: new Set(numbersIn(x.quote, true)) }));
  return numbersAt(text).filter(({ n, where, near, shown }) => !good.some((x) => {
    if (!x.in.has(n) || !x.said.has(n)) return false;
    // The owner vouched for one sentence, word for word. "Gained" is not "lost".
    if (x.owner) return x.claim === plainly(shown.slice(0, 400));
    if (!agrees(near, x.quote, n)) return false;
    // The claim may carry the link between other words for the same thing, never a new thing to count.
    return alike(where, x.quote, n) || (!apart(where, x.quote, n) && alike(where, x.claim, n) && alike(x.claim, x.quote, n));
  })).map(({ n, shown }) => ({ n, shown }));
}
/** What a drawing shows, as something its own description may repeat. The drawing itself is checked like every other public word. */
export const drawn = (text: string): Backing[] => numbersAt(text).map((x) => ({ claim: x.where, quote: x.where, ok: true }));
export const names = (list: { n: string }[]) => [...new Set(list.map((x) => x.n))];
/** The same, by the sentence they stand in, so the owner sees what they vouch for. */
export const stand = (list: { n: string; shown: string }[]) => [...new Set(list.map((x) => x.shown))].map((shown) => ({ shown: shown.slice(0, 400), n: names(list.filter((x) => x.shown === shown)) }));
/** "I checked these myself", written down as the sentences they stand in. */
export const vouched = (list: { n: string; shown: string }[]): Required<Backing>[] => [...new Map(list.map((x) => [`${x.n}|${x.shown}`, x])).values()].map((x) => ({ claim: x.shown.slice(0, 400), ref: 'owner', quote: `Checked by you: ${x.shown.slice(0, 400)}`, ok: true }));
const ASKING = new Set('post posts video article graphic picture write draft drafts tell share say story something anything'.split(' ').map(stem));
/** The words that say what a text is about. Empty for "something about this week". */
export const topics = (text: string) => new Set([...gist(readable(text).join(' ')).strong].filter((w) => !ASKING.has(w)));
