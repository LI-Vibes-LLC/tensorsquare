// Matching a search against a text outside the keyword index, the way the index would (search_fts: tokenize =
// 'porter unicode61 remove_diacritics 2'): tokens are runs of letters and digits, case and accents folded, each
// reduced by the Porter stemmer; a phrase is consecutive tokens; a prefix term matches a token starting with it.
// Used by as-of searches, which check a record's text as it was then (search.ts), not today's indexed text.

export interface QueryPart {
  words: string[];
  prefix: boolean;
}

export interface MatchSpec {
  positive: QueryPart[];
  negative: QueryPart[];
  /** Any positive part suffices (else all must match). */
  any: boolean;
}

/** unicode61 with remove_diacritics: letter/digit runs, lowercased, accents removed. */
export function tokenize(text: string): string[] {
  return (
    text
      .normalize('NFKD')
      .replace(/\p{M}+/gu, '')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

// ---------------------------------------------------------------- Porter stemmer (M.F. Porter, 1980)
const step2: Record<string, string> = {
  ational: 'ate', tional: 'tion', enci: 'ence', anci: 'ance', izer: 'ize', bli: 'ble', alli: 'al', entli: 'ent', eli: 'e', ousli: 'ous',
  ization: 'ize', ation: 'ate', ator: 'ate', alism: 'al', iveness: 'ive', fulness: 'ful', ousness: 'ous', aliti: 'al', iviti: 'ive', biliti: 'ble', logi: 'log',
};
const step3: Record<string, string> = { icate: 'ic', ative: '', alize: 'al', iciti: 'ic', ical: 'ic', ful: '', ness: '' };
const c = '[^aeiou]';
const v = '[aeiouy]';
const C = `${c}[^aeiouy]*`;
const V = `${v}[aeiou]*`;
const mgr0 = new RegExp(`^(${C})?${V}${C}`);
const meq1 = new RegExp(`^(${C})?${V}${C}(${V})?$`);
const mgr1 = new RegExp(`^(${C})?${V}${C}${V}${C}`);
const sV = new RegExp(`^(${C})?${v}`);

/** The Porter stem of a lowercase ASCII word (other words are returned as they are, as FTS5's porter does). */
export function porterStem(word: string): string {
  if (word.length < 3 || !/^[a-z]+$/.test(word)) return word;
  let w = word;
  const firstch = w[0]!;
  if (firstch === 'y') w = firstch.toUpperCase() + w.slice(1);
  // Step 1a
  if (/^(.+?)(ss|i)es$/.test(w)) w = w.replace(/^(.+?)(ss|i)es$/, '$1$2');
  else if (/^(.+?)([^s])s$/.test(w)) w = w.replace(/^(.+?)([^s])s$/, '$1$2');
  // Step 1b
  let m: RegExpExecArray | null;
  if ((m = /^(.+?)eed$/.exec(w))) {
    if (mgr0.test(m[1]!)) w = w.slice(0, -1);
  } else if ((m = /^(.+?)(ed|ing)$/.exec(w))) {
    const stem = m[1]!;
    if (sV.test(stem)) {
      w = stem;
      if (/(at|bl|iz)$/.test(w)) w += 'e';
      else if (/([^aeiouylsz])\1$/.test(w)) w = w.slice(0, -1);
      else if (new RegExp(`^${C}${v}[^aeiouwxy]$`).test(w)) w += 'e';
    }
  }
  // Step 1c
  if ((m = /^(.+?)y$/.exec(w)) && sV.test(m[1]!)) w = `${m[1]}i`;
  // Step 2
  if ((m = /^(.+?)(ational|tional|enci|anci|izer|bli|alli|entli|eli|ousli|ization|ation|ator|alism|iveness|fulness|ousness|aliti|iviti|biliti|logi)$/.exec(w))) {
    if (mgr0.test(m[1]!)) w = m[1]! + step2[m[2]!]!;
  }
  // Step 3
  if ((m = /^(.+?)(icate|ative|alize|iciti|ical|ful|ness)$/.exec(w))) {
    if (mgr0.test(m[1]!)) w = m[1]! + step3[m[2]!]!;
  }
  // Step 4
  if ((m = /^(.+?)(al|ance|ence|er|ic|able|ible|ant|ement|ment|ent|ou|ism|ate|iti|ous|ive|ize)$/.exec(w))) {
    if (mgr1.test(m[1]!)) w = m[1]!;
  } else if ((m = /^(.+?)(s|t)(ion)$/.exec(w))) {
    if (mgr1.test(m[1]! + m[2]!)) w = m[1]! + m[2]!;
  }
  // Step 5
  if ((m = /^(.+?)e$/.exec(w))) {
    const stem = m[1]!;
    if (mgr1.test(stem) || (meq1.test(stem) && !new RegExp(`^${C}${v}[^aeiouwxy]$`).test(stem))) w = stem;
  }
  if (/ll$/.test(w) && mgr1.test(w)) w = w.slice(0, -1);
  if (firstch === 'y') w = firstch + w.slice(1);
  return w;
}

/**
 * Whether a text matches a search: its positive parts (all, or any) and none of its excluded parts. Given columns
 * (the index's title, headings, tags, body), a phrase matches within one column, as in the index.
 */
export function textMatches(text: string | string[], spec: MatchSpec): boolean {
  const columns = (Array.isArray(text) ? text : [text]).map((t) => {
    const raw = tokenize(t);
    return { raw, stems: raw.map(porterStem) };
  });
  const part = (p: QueryPart): boolean => columns.some(({ raw, stems }) => inColumn(p, raw, stems));
  if (spec.negative.some(part)) return false;
  if (!spec.positive.length) return true;
  return spec.any ? spec.positive.some(part) : spec.positive.every(part);
}

function inColumn(p: QueryPart, raw: string[], stems: string[]): boolean {
  const q = p.words.flatMap(tokenize);
  if (!q.length) return false;
  const qs = q.map(porterStem);
  const last = qs.length - 1;
  for (let i = 0; i + qs.length <= stems.length; i++) {
    let ok = true;
    for (let j = 0; j < qs.length && ok; j++) {
      const k = i + j;
      // A prefix term (the last word of its part) matches a token beginning with it, stemmed or as written.
      ok = j === last && p.prefix ? raw[k]!.startsWith(q[j]!) || stems[k]!.startsWith(qs[j]!) : stems[k] === qs[j];
    }
    if (ok) return true;
  }
  return false;
}