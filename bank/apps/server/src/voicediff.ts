// Comparing a draft with what was posted (voice.ts): the text as a person wrote it (leading @mentions and links
// stripped, whitespace folded), edit ratios, a similarity score for matching posts to drafts, the edit class, and a
// word-level diff for the GUI. Pure functions; every one is bounded (long texts fall back to word-level work).

/** Longest text compared character by character (above it, edit ratios are computed over words): a couple of posts' worth. */
const CHAR_LIMIT = 600;
/** Most words a word-level edit distance works through; past it, the rest counts as changed. */
const WORD_LIMIT = 1000;
/** Most tokens (words and the gaps between) a diff lines up; past it, the rest shows as deleted and added whole. */
const DIFF_LIMIT = 1200;

/**
 * The text a person wrote: a reply's leading @mention chain and every link removed (they are the platform's, not the
 * writer's), whitespace folded. Case is kept (the diff shows it); comparisons lower-case it themselves.
 */
export function ownText(text: string): string {
  return text
    .replace(/^(?:\s*@[\w.-]{1,50})+/u, '')
    .replace(/https?:\/\/\S+/giu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * A posted text as kept: the leading @mention chain and every link removed, spaces within a line folded, and at most
 * one blank line between paragraphs, but its line breaks and paragraphs kept (they are part of how the person writes).
 */
export function postedText(text: string): string {
  return text
    .replace(/^(?:\s*@[\w.-]{1,50})+/u, '')
    .replace(/https?:\/\/\S+/giu, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+/gu, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Words for comparison: letters and digits (any script) with inner apostrophes, lower-cased. */
export function words(text: string): string[] {
  // Every word (texts are at most 25,000 characters): the expensive comparisons bound themselves (boundedDistance), and a
  // change past any cut would otherwise go unseen.
  return text.toLowerCase().match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) ?? [];
}

/** Levenshtein distance between two sequences (two rows; both bounded by the callers). */
function levenshtein<T>(a: ArrayLike<T>, b: ArrayLike<T>): number {
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = new Array<number>(b.length + 1);
  let cur = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    [prev, cur] = [cur, prev];
  }
  return prev[b.length]!;
}

/**
 * Edit distance, bounded: what both share at the start and the end is set aside first (it costs nothing, however long),
 * then the first `limit` items of what is left are compared, and whatever lies past the limit counts as changed.
 */
function boundedDistance<T>(a: T[], b: T[], limit: number): number {
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let e = 0;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  const midA = a.slice(s, a.length - e);
  const midB = b.slice(s, b.length - e);
  const x = midA.slice(0, limit);
  const y = midB.slice(0, limit);
  return levenshtein(x, y) + Math.max(midA.length - x.length, midB.length - y.length);
}

/**
 * The cells an edit ratio of these texts works through (charEditRatio, or its word-level fallback): what a caller's
 * comparison budget is spent on.
 */
export function compareCost(draft: string, final: string): number {
  const a = ownText(draft);
  const b = ownText(final);
  if (a.length <= CHAR_LIMIT && b.length <= CHAR_LIMIT) return a.length * b.length;
  return Math.min(words(a).length, WORD_LIMIT) * Math.min(words(b).length, WORD_LIMIT);
}

/** Normalized character edit ratio, 0 (same) to 1: Levenshtein over the longer length (word-level for long texts). */
export function charEditRatio(draft: string, final: string): number {
  const a = ownText(draft).toLowerCase();
  const b = ownText(final).toLowerCase();
  if (!a && !b) return 0;
  if (a.length <= CHAR_LIMIT && b.length <= CHAR_LIMIT) return levenshtein(a, b) / Math.max(a.length, b.length);
  return tokenEditRatio(draft, final);
}

/** Normalized word edit ratio, 0 to 1. */
export function tokenEditRatio(draft: string, final: string): number {
  const a = words(ownText(draft));
  const b = words(ownText(final));
  if (!a.length && !b.length) return 0;
  return Math.min(1, boundedDistance(a, b, WORD_LIMIT) / Math.max(a.length, b.length));
}

/** Word-set Jaccard similarity, 0 to 1. */
export function jaccard(a: string, b: string): number {
  const x = new Set(words(ownText(a)));
  const y = new Set(words(ownText(b)));
  if (!x.size && !y.size) return 1;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both);
}

/** How alike a posted text is to a draft, for matching: the larger of word-set Jaccard and 1 - the edit ratio. */
export function similarity(draft: string, final: string): number {
  return Math.max(jaccard(draft, final), 1 - charEditRatio(draft, final));
}

export type EditClass = 'unchanged' | 'light' | 'moderate' | 'rewrite';

/** The edit class from the character edit ratio: unchanged (0), light (< 0.15), moderate (< 0.6), rewrite. */
export function editClass(ratio: number): EditClass {
  if (ratio === 0) return 'unchanged';
  if (ratio < 0.15) return 'light';
  if (ratio <= 0.6) return 'moderate';
  return 'rewrite';
}

export interface DiffPart {
  op: 'same' | 'del' | 'add';
  text: string;
}

/** Tokens for the diff: words and the space or punctuation between them, so the parts join back into the text. */
function diffTokens(text: string): string[] {
  return text.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*|\s+|[^\p{L}\p{N}\s]/gu) ?? [];
}

/**
 * A word-level diff from draft to final (longest common subsequence): parts to show struck through (del), new (add)
 * and kept (same). What both begin and end with is kept as it is first (QC341-4: identical long posts showed their
 * tails as rewritten); past DIFF_LIMIT tokens of what differs on either side, the rest is shown as deleted and added
 * whole.
 */
export function wordDiff(draft: string, final: string): DiffPart[] {
  const ta = diffTokens(draft);
  const tb = diffTokens(final);
  let p = 0;
  while (p < ta.length && p < tb.length && ta[p] === tb[p]) p++;
  let s = 0;
  while (s < ta.length - p && s < tb.length - p && ta[ta.length - 1 - s] === tb[tb.length - 1 - s]) s++;
  const parts: DiffPart[] = [];
  if (p) parts.push({ op: 'same', text: ta.slice(0, p).join('') });
  for (const part of middleDiff(ta.slice(p, ta.length - s), tb.slice(p, tb.length - s))) {
    const last = parts.at(-1);
    if (last && last.op === part.op) last.text += part.text;
    else parts.push(part);
  }
  if (s) {
    const tail = ta.slice(ta.length - s).join('');
    const last = parts.at(-1);
    if (last && last.op === 'same') last.text += tail;
    else parts.push({ op: 'same', text: tail });
  }
  return parts;
}

/** The diff of what differs between the common start and end (bounded by DIFF_LIMIT tokens a side). */
function middleDiff(a: string[], b: string[]): DiffPart[] {
  const n = Math.min(a.length, DIFF_LIMIT);
  const m = Math.min(b.length, DIFF_LIMIT);
  // lcs[i][j]: the LCS length of a[i..n) and b[j..m), one row at a time from the end (Int32Array rows).
  const rows: Int32Array[] = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) rows[i]![j] = a[i] === b[j] ? rows[i + 1]![j + 1]! + 1 : Math.max(rows[i + 1]![j]!, rows[i]![j + 1]!);
  }
  const parts: DiffPart[] = [];
  const push = (op: DiffPart['op'], text: string) => {
    const last = parts.at(-1);
    if (last && last.op === op) last.text += text;
    else parts.push({ op, text });
  };
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      push('same', a[i]!);
      i++;
      j++;
    } else if (rows[i + 1]![j]! >= rows[i]![j + 1]!) push('del', a[i++]!);
    else push('add', b[j++]!);
  }
  while (i < n) push('del', a[i++]!);
  while (j < m) push('add', b[j++]!);
  if (a.length > n) push('del', a.slice(n).join(''));
  if (b.length > m) push('add', b.slice(m).join(''));
  return parts;
}

/** The words removed and added from draft to final (lower-cased), for distillation's signals. */
export function changedWords(draft: string, final: string): { removed: string[]; added: string[] } {
  const removed: string[] = [];
  const added: string[] = [];
  for (const p of wordDiff(ownText(draft), ownText(final))) {
    if (p.op === 'del') removed.push(...words(p.text));
    if (p.op === 'add') added.push(...words(p.text));
  }
  return { removed, added };
}
