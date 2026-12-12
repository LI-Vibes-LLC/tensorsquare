// Layer 3 of a record: a plain-text copy of the canonical Markdown, built only for search.
// Markup is stripped, link text is kept, URLs are dropped, and headings go to their own column
// so they can be weighted above body text. Always rebuildable from layer 2.

export interface IndexText {
  title: string;
  headings: string;
  body: string;
}

const CITATION = /\[rec_[0-9a-z]{26}\]/g;
const URL_RE = /\b(?:https?|ftp|mailto|file):[^\s<>()\]]+/gi;

/** For each position, where the next `ch` is at or after it (`s.length` if none): one pass from the end. */
function nextOf(s: string, ch: string): Int32Array {
  const out = new Int32Array(s.length + 2).fill(s.length);
  for (let i = s.length - 1; i >= 0; i--) out[i] = s[i] === ch ? i : out[i + 1]!;
  return out;
}

/**
 * Links and images keep their text: `[text](url)`, `![alt](url)`, `[text][ref]`. One linear pass
 * (a regex rescans the rest of the line from every bracket that is never closed).
 */
function linkText(s: string): string {
  if (!s.includes('[')) return s;
  const close = nextOf(s, ']');
  const paren = nextOf(s, ')');
  let out = '';
  let at = 0;
  for (let i = s.indexOf('['); i >= 0; i = s.indexOf('[', i)) {
    const c = close[i + 1]!; // the text runs to the first ']' (it may hold '[')
    if (c >= s.length) break; // no ']' anywhere after: nothing more can match
    const image = i > at && s[i - 1] === '!';
    let end = -1;
    if (s[c + 1] === '(' && paren[c + 2]! < s.length) end = paren[c + 2]! + 1;
    else if (!image && s[c + 1] === '[' && close[c + 2]! < s.length) end = close[c + 2]! + 1;
    if (end < 0 || (!image && c === i + 1)) {
      i++;
      continue;
    }
    out += s.slice(at, image ? i - 1 : i) + s.slice(i + 1, c);
    at = i = end;
  }
  return out + s.slice(at);
}

/** Autolinks (`<https://…>`) and HTML tags become a space; linear, like linkText. */
function stripTags(s: string): string {
  if (!s.includes('<')) return s;
  const gt = nextOf(s, '>');
  const opener = /\/?[a-z]|(?:https?|mailto):/iy;
  let out = '';
  let at = 0;
  for (let i = s.indexOf('<'); i >= 0; i = s.indexOf('<', i)) {
    const g = gt[i + 1]!;
    if (g >= s.length) break;
    opener.lastIndex = i + 1;
    if (!opener.test(s)) {
      i++;
      continue;
    }
    out += `${s.slice(at, i)} `;
    at = i = g + 1;
  }
  return out + s.slice(at);
}

function inline(s: string): string {
  return (
    stripTags(linkText(s.replace(CITATION, ' ')))
      .replace(URL_RE, ' ')
      .replace(/`+/g, '')
      .replace(/(\*{1,3}|~~)/g, '')
      // Emphasis underscores only at word edges, so snake_case identifiers survive.
      .replace(/(^|[^\p{L}\p{N}])_+|_+(?=[^\p{L}\p{N}]|$)/gu, '$1 ')
      .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_m, e: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' })[e] ?? ' ')
  );
}

function squash(s: string): string {
  return s.replace(/[ \t\f\v]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** A table's separator row (`|---|:--:|`): cells of three or more dashes, each followed by a pipe. Linear. */
function tableSeparator(raw: string): boolean {
  const t = raw.trim();
  const cells = (t.startsWith('|') ? t.slice(1) : t).split('|');
  const last = cells.pop()!.trim(); // after the last pipe: an optional last cell
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell.trim())) && /^(?::?-*:?)?$/.test(last);
}

/** `headingsInline` also keeps each heading in the body where it occurs (used for embeddings). */export function toIndexText(title: string, markdown: string, opts: { headingsInline?: boolean } = {}): IndexText {
  const headings: string[] = [];
  const body: string[] = [];
  let fence: string | null = null;

  for (const raw of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(raw);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (fence === null) fence = marker[0]!;
      else if (marker[0] === fence) fence = null;
      continue;
    }
    if (fence !== null) {
      body.push(raw); // code is searchable as-is
      continue;
    }
    if (/^\s{0,3}\[[^\]]+\]:\s*\S+/.test(raw)) continue; // link reference definitions
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(raw)) continue; // horizontal rules
    const heading = /^\s{0,3}#{1,6}\s+/.exec(raw);
    if (heading) {
      // Its text, without a closing run of #s (trimmed by hand: a lazy regex is quadratic on long spaces).
      const text = raw.slice(heading[0].length).trimEnd().replace(/(?:^|\s)#+$/, '').trimEnd();
      headings.push(inline(text));
      if (opts.headingsInline) body.push(inline(text));
      continue;
    }
    const line = (tableSeparator(raw) ? '' : raw)
      .replace(/^\s*(?:>\s*)+/, '') // blockquotes
      .replace(/^\s*(?:[-*+]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?/, '') // list markers and task boxes
      .replace(/\|/g, ' ');
    body.push(inline(line));
  }

  return { title: squash(inline(title)), headings: squash(headings.join('\n')), body: squash(body.join('\n')) };
}

/** The text a record's vectors are built from: layer 3 with headings in place, title first. */
export function toEmbedText(title: string, markdown: string): string {
  const t = toIndexText(title, markdown, { headingsInline: true });
  return t.body ? `${t.title}\n\n${t.body}` : t.title;
}
