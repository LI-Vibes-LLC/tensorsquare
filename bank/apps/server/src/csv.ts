import { SECRET_KEY_RE } from './secrets.js';

// CSV and TSV: the cells of a column named like a credential (password, api_key, token, …) are
// credentials whatever they look like, as a JSON field of that name would be. Text rules alone see
// "alice,ExampleOnlyPassword47" and find nothing. This parses the table once (quoted fields, ""
// escapes and line breaks inside quotes included), replaces those cells, and leaves every other
// byte as it was. A table that can't be parsed (an unclosed quote) is refused: it can't be checked.

export class DelimitedError extends Error {}

const MARKER = '[REDACTED:secret-field]';

/** A header cell names a credential column ("Password", "API key", "client_secret"). */
function secretHeader(name: string): boolean {
  const n = name.trim().replace(/^﻿/, '');
  return SECRET_KEY_RE.test(n) || SECRET_KEY_RE.test(n.replace(/[\s.]+/g, '_'));
}

/** Redacts the cells under credential-named header columns; throws DelimitedError if malformed. */
export function redactDelimited(text: string, sep: ',' | '\t'): { text: string; count: number } {
  const edits: { start: number; end: number; quoted: boolean }[] = [];
  let secretCols: Set<number> | null = null;
  let row = 0;
  let col = 0;
  let header: string[] = [];
  // A byte-order mark before the first header isn't part of it (a quoted first header must still
  // be read as quoted); it stays in the text as it was.
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const n = text.length;
  const endField = (start: number, end: number, value: string, quoted: boolean) => {
    if (row === 0) header.push(value);
    // An existing marker is left as it is (and not counted): redacting twice changes nothing.
    else if (secretCols?.has(col) && value.trim() !== '' && value.trim() !== MARKER) edits.push({ start, end, quoted });
  };
  const endRow = () => {
    if (row === 0) {
      secretCols = new Set(header.flatMap((h, k) => (secretHeader(h) ? [k] : [])));
      header = [];
    }
    row++;
    col = 0;
  };
  // Rows end at LF, CRLF or a lone CR (old Mac exports), outside quotes.
  const isBreak = (ch: string | undefined) => ch === '\n' || ch === '\r';
  while (i < n) {
    const start = i;
    if (text[i] === '"') {
      // Quoted: up to the closing quote ("" is an escaped quote); then a separator, a line break or the end.
      let j = i + 1;
      let value = '';
      for (;;) {
        const q = text.indexOf('"', j);
        if (q < 0) throw new DelimitedError('A quoted field is never closed.');
        value += text.slice(j, q);
        if (text[q + 1] === '"') {
          value += '"';
          j = q + 2;
          continue;
        }
        j = q + 1;
        break;
      }
      if (j < n && text[j] !== sep && !isBreak(text[j])) throw new DelimitedError('Text follows a quoted field.');
      endField(start, j, value, true);
      i = j;
    } else {
      let j = i;
      while (j < n && text[j] !== sep && !isBreak(text[j])) j++;
      endField(start, j, text.slice(start, j), false);
      i = j;
    }
    if (i === n) {
      endRow(); // a last line without a line break
      break;
    }
    if (text[i] === sep) {
      col++;
      i++;
      if (i === n) {
        endField(i, i, '', false); // a trailing separator: one more, empty field
        endRow();
      }
      continue;
    }
    endRow(); // a line break: CRLF counts once
    i += text[i] === '\r' && text[i + 1] === '\n' ? 2 : 1;
  }  if (edits.length === 0) return { text, count: 0 };
  let out = '';
  let at = 0;
  for (const e of edits) {
    out += text.slice(at, e.start) + (e.quoted ? `"${MARKER}"` : MARKER);
    at = e.end;
  }
  return { text: out + text.slice(at), count: edits.length };
}
