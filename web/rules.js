// Finds the rules in a pasted CLAUDE.md, AGENTS.md or plain list. Rules only, and the owner ticks what counts.
const RULE = /\b(?:never|always|do not|don't|must|avoid|prefer|only|should|use|no|keep|ensure|make sure|ask|run|write|add|follow|include)\b/i, NOISE = /^(?:see|example|e\.g\.|note)\b|:\s*$|^https?:|^`[^`]+`\s*(?:-|–|:)?\s*[^.]{0,40}$/i;
export function rulesIn(text) {
  const seen = new Set(), out = [], flat = (s) => s.replace(/\*\*|__/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' ').trim();
  // A line that goes on below its first one, set in under it, is one rule.
  const lines = String(text).replace(/```[\s\S]*?(?:```|$)/g, '\n').replace(/(\n\s*(?:[-*+]|\d+[.)])\s[^\n]*)((?:\n[ \t]{2,}(?![-*+]\s|\d+[.)]\s)\S[^\n]*)+)/g, (_, a, b) => a + b.replace(/\n\s*/g, ' ')).split(/\r?\n/), listed = lines.some((l) => /^\s*(?:[-*+]|\d+[.)])\s+/.test(l));
  let head = '';
  for (const l of lines) {
    const h = /^#+\s+(.*)$/.exec(l);
    if (h) { head = flat(h[1]); continue; }
    // In a file with lists the rules are in the lists. In plain lines each line is one.
    if (listed && !/^\s*(?:[-*+]|\d+[.)])\s+/.test(l)) continue;
    const t = flat(l.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ x]\]\s+)?/, ''));
    if (t.length < 12 || t.length > 400 || !RULE.test(t) || NOISE.test(t) || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push({ statement: /[.!?)`]$/.test(t) ? t : `${t}.`, about: subject(t, head) });
  }
  return out.slice(0, 80);
}
/** What a rule is about, for its title: its first words that say something. */
function subject(t, head) {
  const w = t.replace(/[`"“”]/g, '').split(/[.:;,(]/)[0].split(' ').filter((x) => x), s = w.slice(0, 8).join(' ');
  return (s.length > 12 ? s : `${head ? `${head}: ` : ''}${s}`).slice(0, 110);
}
/** One after the other. Two rules can start with the same words: the second then has its whole sentence as its title. The very same rule is not settled twice. Says how many are new. */
export async function settleAll(rules, settle) {
  let n = 0;
  for (const r of rules) for (const about of [r.about, r.statement.slice(0, 110)]) try {
    await settle(about, r.statement);
    n++;
    break;
  } catch (e) {
    if (e.status !== 409) throw e;
    if (e.message.includes(`"${r.statement}"`)) break;
  }
  return n;
}
/** What a sentence is about, for its title: what stands before the verb, or the first words of an order. The owner can change it. */
const VERB = /^(?:is|are|was|were|be|has|have|had|may|must|can|cannot|can't|will|should|do|does|don't|doesn't|lasts?|costs?|goes|go|comes?|ends?|starts?|begins?|takes?|uses?|runs?|shows?|holds?|keeps?|gets?|gives?|stays?|needs?|happens?|closes?|opens?|answers?|sends?|works?|lives?|belongs?|means|says?|reads?|writes?|supports?|allows?|contains?|looks?|remains?|ships?|restarts?|expires?|becomes?|changes?)$/i, ORDER = /^(?:never|always|do|don't|no|only|use|keep|ask|run|write|add|avoid|make|put|show|call|say|send|commit|push|deploy|release|test|check|prefer|follow|leave|start|stop|install|store|give|take|let|when|before|after|if|we|nobody|everybody|people)$/i, NUMBER = /^[$£€]?\d/;
export function titleOf(sentence) {
  const w = String(sentence).replace(/["“”`]/g, '').split(/[.:;!?]\s|\n/)[0].trim().split(/\s+/).filter(Boolean), at = ORDER.test(w[0] ?? '') ? -1 : w.findIndex((x, i) => i > 0 && VERB.test(x));
  // "It runs on Fly" and "There is no dark mode" say nothing before the verb.
  if (/^(?:it|this|that|there|these|those)$/i.test(w[0] ?? '')) return cap(w.slice(0, 7));
  const l = (at > 0 && at <= 7 ? w.slice(0, at) : w.slice(0, 7)).filter((x) => !NUMBER.test(x));
  return cap(/^(?:the|a|an|our|my)$/i.test(l[0] ?? '') && l.length > 1 ? l.slice(1) : l);
}
const cap = (l) => { const t = l.join(' ').replace(/[,.;:!?]+$/, ''); return (t.charAt(0).toUpperCase() + t.slice(1)).slice(0, 110); };
/** The value in a sentence, when there is just one: an amount, or a number with what it counts. */
export function valueOf(sentence) {
  const s = String(sentence);
  if ((s.match(/\d[\d,.]*/g) ?? []).length !== 1) return '';
  return (/(?:(?<=^|[\s(])[-\u2212])?(?:[$£€]\s?\d[\d,.]*[km]?\b|\b\d[\d,.]*\s?(?:%|(?!and\b|or\b|to\b|in\b|on\b|at\b|is\b|are\b)[a-z]+))/i.exec(s)?.[0] ?? '').replace(/[.,]$/, '');
}
const PERIODS = { ms: 'millisecond', millisecond: 'millisecond', s: 'second', second: 'second', sec: 'second', minute: 'minute', min: 'minute', hour: 'hour', hr: 'hour', h: 'hour', day: 'day', daily: 'day', week: 'week', wk: 'week', weekly: 'week', month: 'month', mo: 'month', mth: 'month', monthly: 'month', quarter: 'quarter', quarterly: 'quarter', year: 'year', yr: 'year', yearly: 'year', annually: 'year', annum: 'year' };
/** What can be put in the place of one another: a time for a time, a size for a size, a length for a length. */
const KIN = [[...new Set(Object.values(PERIODS))], ['kb', 'mb', 'gb', 'tb'], ['mm', 'cm', 'm', 'km']];
const MONEY = { usd: '$', dollar: '$', eur: '€', euro: '€', gbp: '£', pound: '£', jpy: '¥', yen: '¥', inr: '₹', rupee: '₹', cad: 'cad', aud: 'aud', chf: 'chf', sek: 'sek', nok: 'nok', dkk: 'dkk' };
/** What stands before a value that holds no more: "not $29", "never npm", "instead of Postgres", "no longer costs $29", "stopped using main", "moved from Postgres to". Only within its own part of the sentence. */
const OLD = /(?:\b(?:not|never|without|avoid|over|than|instead of|was|were|used to be|down from|up from|previously|formerly|replac(?:es|ed|ing))\s+(?:(?:the|an?|our|to|from|on|in|at|use|using)\s+){0,2}|\b(?:no longer|no more|not any ?more|do(?:es)? not|did not|don['’]t|doesn['’]t|cannot|can['’]t|stop(?:ped|s)?|quit)\s+(?:[\p{L}’'-]+\s+){0,4}|\b(?:move|moved|moving|switch|switched|switching|migrate|migrated|migrating|change|changed|changing|go|goes|went|gone)\s+(?:[\p{L}’'-]+\s+){0,3}from\s+(?:(?:the|an?|our)\s+)?)$/iu, one = (w) => (w ?? '').toLowerCase().replace(/(?<=..)s$/, ''), lone = (w) => /^(?:and|or|to|in|on|at|is|are|for|from|of|with|by|then|but|as|plu|minu)$/.test(w);
/** Every amount in a sentence: with its sign, its currency or what it counts, and for how long it buys. A number inside a name (us-east-1) is none. `old`: named as what it was, as in "was $29" or "not $29". */
const amounts = (s) => [...String(s).matchAll(/((?<![\p{L}\p{N}%)])[-\u2212])?(?:([$£€¥₹])([-\u2212])?|\b(USD|EUR|GBP|JPY|INR|CAD|AUD|CHF|SEK|NOK|DKK)\s)?\s?(?<!\p{L}[-\u2212._/]?)(\d(?:[\d,.]*\d)?)([km]\b)?(?:\s?(%|(?!(?:an?|per|each|every)\b)\p{L}+))?((?:\s?\/\s?|\s+(?:per|an?|each|every)\s+)(\p{L}+))?/giu)].map((m) => {
  const [all, minus, sign, minus2, code, num, km, word, buys, every] = m, w = one(word), money = sign ?? MONEY[one(code)] ?? MONEY[w] ?? null, period = PERIODS[one(every)] ?? (money && !MONEY[w] ? PERIODS[w] : undefined) ?? null, unit = money ? '' : w === '%' ? '%' : lone(w) ? '' : PERIODS[w] ?? w;
  const n = `${minus || minus2 ? '-' : ''}${num.replace(/,(?=\d{3})/g, '').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')}${(km ?? '').toLowerCase()}`, at = m.index + all.length - all.trimStart().length, last = all.lastIndexOf(num) + num.length;
  // As it is written: "$49", "49 USD", "-15%", "14 days". What stands behind money and says how long it buys comes with it only when the value had that too.
  const counted = !sign && !code && word && !lone(w) ? `${/^\s/.test(all.slice(last)) ? ' ' : ''}${word}` : '', text = `${minus ?? ''}${sign ?? (code ? `${code} ` : '')}${minus2 ?? ''}${num}${km ?? ''}${counted}`, long = !period ? '' : PERIODS[one(every)] ? buys.trimEnd() : ` ${word}`;
  return { n, money, unit, per: period, text, whole: `${text}${long}`, old: OLD.test(String(s).slice(0, at)) };
});
/** Does this amount say what that value says? A bare number says it when the value is one. For money it has to be money. */
const agrees = (v, a) => v.n === a.n && (!v.money || v.money === a.money) && (!v.unit || v.unit === a.unit) && !(v.per && a.per && v.per !== a.per);
const kin = (a, b) => (a.money || b.money ? !!a.money && !!b.money : a.unit === b.unit || KIN.some((l) => l.includes(a.unit) && l.includes(b.unit)));
/**
 * The value that goes with a sentence that is written anew. It stays while the sentence still says it, and also when it never stood in the
 * sentence: then it is something of its own. When only the old sentence said it, it goes with that one, and the one amount of its kind in the
 * new sentence takes its place. When two could be meant, or only something of another kind stands there, none does. The form and the memory both ask here.
 */
export function valueAfter(was, sentence) {
  const v = String(was?.value ?? '').trim(), before = String(was?.statement ?? ''), now = String(sentence);
  if (!v || before === now) return v;
  // A name, a path, a version: it is said when it stands there, letter by letter, and not as a part of a longer one. The sign of a number belongs to it.
  const literal = (s) => [...s.matchAll(new RegExp(`(?<![\\p{L}\\p{N}])(?<![\\p{L}\\p{N}][-_/.])(?<![-\\u2212][$£€¥₹]?)${v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}]|[.,:]\\d|[-_/][\\p{L}\\p{N}])`, 'giu'))].some((m) => !OLD.test(s.slice(0, m.index)));
  const [mine, more] = amounts(v), flat = (x) => x.replace(/\s+/g, '');
  if (!mine || more || ![mine.text, mine.whole].some((x) => flat(x) === flat(v))) return !literal(before) || literal(now) ? v : '';
  const there = amounts(before), here = amounts(now).filter((a) => !a.old), had = there.find((a) => agrees(mine, a));
  if (!had) return literal(before) && !literal(now) ? '' : v;
  // A bare number is of the kind that the old sentence gave it.
  const is = { ...mine, money: mine.money ?? had.money, unit: mine.unit || had.unit }, like = here.filter((a) => kin(is, a)), as = (a) => (mine.per ? a.whole : a.text);
  // How long it buys was said, and is not said any more: then the value does not say it either.
  const says = here.find((a) => agrees(is, a) && !(mine.per && had.per && !a.per));
  if (says) return like.some((a) => a !== says && !agrees(is, a) && !there.some((b) => agrees(b, a) && agrees(a, b))) ? '' : v;
  return like.length === 1 ? as(like[0]) : '';
}
/** An order to whoever works here is a rule. What is so is a decision. */
export const kindOf = (sentence) => (/^\s*(?:never|always|do not|don't|no\b|only|use|keep|ask|run|write|add|avoid|make sure|prefer|follow|every|each|all|nobody|commit|before|after|when(?:ever)?)\b|\b(?:must|never|always|should)\b/i.test(String(sentence)) ? 'rule' : 'decision');
