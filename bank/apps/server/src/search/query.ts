// Turns what a person types into a safe FTS5 MATCH expression. Every term is quoted, so FTS5
// operators and column filters in user input are treated as text, never as query syntax.
//
//   lantern banner         both words (AND)
//   "incident banner"      exact phrase
//   bann*                  prefix
//   lantern -retro         exclude a word (needs at least one positive term)

import type { MatchSpec } from './textmatch.js';

export interface ParsedQuery {
  match: string;
  terms: string[];
  /** MATCH expression for the -excluded terms alone (applied to meaning-based matches too). */
  exclude: string | null;
  /** The same search as parts (textmatch.ts), for matching a text outside the index (as-of searches). */
  spec: MatchSpec;
  /** MATCH for the positive terms alone (as-of searches find candidates by them, then apply the whole search to the text of that date). */
  positiveMatch: string;
}

const TERM_CHARS = /[\p{L}\p{N}_]+/gu;

/**
 * Common English words an any-word search leaves out: "how to train a puppy" must not match every
 * record containing "to" or "a". (An all-words search keeps them: they narrow, not widen.)
 */
const STOP_WORDS = new Set(
  'a an and are as at be but by can do does for from had has have how i if in into is it its me my no not of on or our so than that the their them then there these they this to us was we were what when where which who why will with you your'.split(' '),
);

function quote(words: string[], prefix: boolean): string {
  return `"${words.join(' ')}"${prefix ? '*' : ''}`;
}

/**
 * `anyTerm` matches records containing any positive term instead of all of them, common words left
 * out (exclusions still apply).
 */
export function parseQuery(input: string, opts: { prefixLast?: boolean; anyTerm?: boolean } = {}): ParsedQuery | null {
  const positives: string[] = [];
  const negatives: string[] = [];
  const terms: string[] = [];
  const spec: MatchSpec = { positive: [], negative: [], any: !!opts.anyTerm };
  const re = /(-?)"([^"]*)"?|(\S+)/g;
  const tokens: { neg: boolean; words: string[]; prefix: boolean; phrase: boolean }[] = [];
  for (const m of input.slice(0, 500).matchAll(re)) {
    if (m[2] !== undefined) {
      const words = m[2].match(TERM_CHARS) ?? [];
      if (words.length) tokens.push({ neg: m[1] === '-', words, prefix: false, phrase: true });
      continue;
    }
    let raw = m[3]!;
    const neg = raw.startsWith('-') && raw.length > 1;
    if (neg) raw = raw.slice(1);
    const prefix = raw.endsWith('*');
    const words = raw.match(TERM_CHARS) ?? [];
    if (words.length) tokens.push({ neg, words, prefix, phrase: false });
  }
  if (opts.prefixLast) {
    const last = tokens.at(-1);
    if (last && !last.phrase && !last.neg && /[\p{L}\p{N}]$/u.test(input)) last.prefix = true;
  }
  for (const t of tokens.slice(0, 32)) {
    if (opts.anyTerm && !t.neg && !t.phrase && !t.prefix && t.words.length === 1 && STOP_WORDS.has(t.words[0]!.toLowerCase())) continue;
    const q = quote(t.words, t.prefix);
    if (t.neg) {
      negatives.push(q);
      spec.negative.push({ words: t.words, prefix: t.prefix });
    } else {
      positives.push(q);
      spec.positive.push({ words: t.words, prefix: t.prefix });
      terms.push(...t.words.map((w) => w.toLowerCase()));
    }
  }
  if (positives.length === 0) return null;
  const positiveMatch = positives.join(opts.anyTerm ? ' OR ' : ' ');
  let match = positiveMatch;
  const exclude = negatives.length ? negatives.join(' OR ') : null;
  if (exclude) match = `(${match}) NOT (${exclude})`;
  return { match, terms, exclude, spec, positiveMatch };
}
