// The secret-assignment scanner: finds the values of quoted settings whose name says they hold a credential
// (DB_PASSWORD="…", $cfg.Password = @'…'@, const apiKey: string = `…`, token: r'…'), in every quoting style, at every
// depth of JSON encoding. It replaces a long list of regular expressions (QC rounds 228-245 kept finding the next variant).
//
// How it reads a text:
//  1. Layers. The text as it is, then decoded once, twice… (a command inside a tool input inside a transcript line), at
//     most MAX_LAYERS times. Each decoding unwraps every well-formed JSON string that holds an escape ("…" with only JSON
//     escapes and no raw line break: its decoded contents in its place, quotes removed, so a string's own escapes can't
//     join it to the text after it) and decodes the escapes outside strings (escaped JSON pasted into ordinary text:
//     password = \"x\"). A quote with an odd run of backslashes before it is escaped and opens no string. Each character
//     keeps the span of the original it came from, so a value found in any layer is cut from the original exactly.
//  2. Sites. In each layer, every secret word (api key, secret, password, passwd, token) that ends a name (password_hint
//     doesn't), followed by closers a name can have (} ] ' " \), an operator (longest first: !== === &&= ??= ||= += .= |=
//     ?= == != := => = :), the gap before the value (Unicode whitespace, line breaks, line continuations, read to their
//     end), and optionally a type between (var password string = …). After a lone ":", a type (password: str = …,
//     password: "str" = …) and "=" on the same line mark an annotation: the value is what follows the "=". A value in
//     parentheses is read inside them too.
//  3. Readings. The value is read by every quoting style its start could open, character by character: "…" PowerShell's
//     way ("" and `x escapes, backslash literal) and the backslash-escaping way; '…' both ways; `…` template; $'…' ANSI-C;
//     @'…'@ / @"…"@ PowerShell here-strings; @"…" C# verbatim; $"…" / $@"…" C# interpolated; prefixed literals (Python
//     r f b u, C/C++ u8 u U L and R"d(…)d", Rust b c r and r#"…"#) and triple quotes; adjacent or concatenated literals
//     as one value ("a" "b", "" + "x", ("a"<line break>"b")); and the whole shell word when segments run together
//     (''"x", "a"'b'c, and in a shell assignment - NAME=… with nothing around the = - pre"x").
//     Every reading's span is kept; the caller merges them, so whichever reading is right the whole literal goes.
//     Every part of a joined value is read the same way as a value alone (one literal model: PowerShell's escapes and
//     here-strings, templates and f-strings with their nested interpolations, raw strings to their own closers, Go raw
//     backticks). Between parts: block comments, one + . or .. operator (and a // comment after it), and in parentheses
//     or a C declaration line comments and bare line breaks; elsewhere a bare line break ends the value (Python).
//     Comments may also sit between a name and its operator, and a // comment between the operator and the value.
//     Quoted names spelled with escapes (cfg["pass\x77ord"], 'pa\ssword') are sites too.
//  4. Fail-closed. A reading with no closing delimiter takes the rest of the text.
//
// Linear time: one pass per layer to decode, one regex scan for sites, and each reading stops at the first delimiter of
// its own kind it can't consume. A site's opening delimiter follows the operator or a gap, never an escape, so readings of
// one kind can't overlap one another (and at most one of each kind runs to the end); gaps end at the next word.
// Here-string closers are indexed once per layer. Every span is clamped to the text.
// Mirrors secretscan.go in the PC collector; both run the shared corpus in apps/server/test/fixtures/secret-corpus.json.

/** Decoding passes (layers beyond the text as it is). */
export const MAX_LAYERS = 6;
/** Longest type read between a name and its assignment. */
const MAX_TYPE = 100;

/** Secret words a setting's name ends with (client_secret and auth_token end in secret and token). */
const NAME_WORD = /api[_-]?key|secret|passw(?:or)?d|token/gi;

/**
 * A variable reference in quoting that substitutes it: an environment-style name (upper case: a literal password written
 * as $tr0ng is not one), braced or not, PowerShell's $env:, Windows' %NAME%, or reading a file ($(cat path), $(< path)).
 * Anything with a default, an expression or a command in it is a literal (${PASS:-hunter2}, $(printf hunter2)).
 */
const EXPANDING_PLACEHOLDER = /^(?:\$[A-Z_][A-Z0-9_]*|\$\{[A-Z_][A-Z0-9_]*\}|\$env:[A-Za-z_][A-Za-z0-9_]*|%[A-Z_][A-Z0-9_]*%|\$\((?:cat[\s\u0085]+|<[\s\u0085]*)[\w./~-]{1,200}\))$/;
/**
 * A template or document placeholder ({{ … }}, <your token>): one in any quoting. Whitespace is JavaScript's plus U+0085,
 * written out the same way in the collector.
 */
const DOC_PLACEHOLDER = /^(?:\{\{[\s\u0085]*[\w.$[\]-]+(?:[\s\u0085]*\|[\s\u0085]*[\w-]+)*[\s\u0085]*\}\}|<[A-Za-z][\w .-]{0,60}>)$/;
/** A template literal that is a single reference and nothing else (`${PW}`, `${process.env.PASS}`). */
const TEMPLATE_PLACEHOLDER = /^\$\{[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*){0,8}\}$/;

/**
 * How a quoting treats `$NAME`: `expanding` (shell and PowerShell double quotes, @"…"@) substitutes variables; `literal`
 * (single quotes, $'…', @'…'@, raw and verbatim strings, joined words) keeps text as written; `template` (a JavaScript
 * template literal) substitutes only `${…}`.
 */
export type Quoting = 'expanding' | 'literal' | 'template';

/** A quoted setting's value is a credential unless it is wholly a placeholder (for its quoting) or a redaction marker. */
export function quotedValue(v: string, quoting: Quoting = 'expanding'): boolean {
  if (!v.length || /^\[REDACTED:[\w-]+\]$/.test(v) || DOC_PLACEHOLDER.test(v)) return false;
  if (quoting === 'expanding') return !EXPANDING_PLACEHOLDER.test(v);
  if (quoting === 'template') return !TEMPLATE_PLACEHOLDER.test(v);
  return true;
}

export interface Span {
  start: number;
  end: number;
}

/**
 * A reading: the value's span, how its quoting treats variables, its text when that isn't the span's (joined), and where
 * its literal ends (past the closer).
 */
interface Reading extends Span {
  quoting: Quoting;
  content?: string;
  after?: number;
}

interface Layer {
  text: string;
  /** Original span of each character (null for the text as it is). */
  from: Int32Array | null;
  to: Int32Array | null;
}

const SIMPLE_ESCAPES: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
const HEX4 = /^[0-9a-fA-F]{4}$/;

/** The JSON escape at s[j] (a backslash): its decoded text and last index, or null. */
function jsonEscape(s: string, j: number): { ch: string; last: number } | null {
  const d = s[j + 1];
  if (d === undefined) return null;
  const simple = SIMPLE_ESCAPES[d];
  if (simple !== undefined) return { ch: simple, last: j + 1 };
  if (d === 'u' && HEX4.test(s.slice(j + 2, j + 6))) return { ch: String.fromCharCode(parseInt(s.slice(j + 2, j + 6), 16)), last: j + 5 };
  return null;
}

/**
 * The text decoded once (see the top), or null if nothing changed. Linear: each character is looked at a bounded number of
 * times; a "string" that turns out malformed (a raw line break, a bad escape, no closing quote) is treated as text outside
 * strings from its opening quote on.
 */
function decodeLayer(prev: Layer): Layer | null {
  const s = prev.text;
  if (!s.includes('\\')) return null;
  const parts: string[] = [];
  const from = new Int32Array(s.length);
  const to = new Int32Array(s.length);
  let n = 0;
  const mapFrom = (k: number) => (prev.from ? prev.from[k]! : k);
  const mapTo = (k: number) => (prev.to ? prev.to[k]! : k + 1);
  /** s[a, b) kept as written. */
  const copy = (a: number, b: number) => {
    if (b <= a) return;
    parts.push(s.slice(a, b));
    for (let k = a; k < b; k++, n++) {
      from[n] = mapFrom(k);
      to[n] = mapTo(k);
    }
  };
  /** One decoded character from s[a..last]. */
  const put = (ch: string, a: number, last: number) => {
    parts.push(ch);
    from[n] = mapFrom(a);
    to[n] = mapTo(last);
    n++;
  };
  let changed = false;
  let copied = 0; // s[copied, i) is kept as written, not yet emitted
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (c === '\\') {
      // An escape outside strings. (An escaped quote is always taken here, so a quote reached below has an even run of
      // backslashes before it: it opens a string.)
      const e = jsonEscape(s, i);
      if (!e) {
        i++;
        continue;
      }
      copy(copied, i);
      put(e.ch, i, e.last);
      copied = i = e.last + 1;
      changed = true;
      continue;
    }
    if (c !== '"') {
      i++;
      continue;
    }
    // A JSON string from i: find its closing quote and whether it holds an escape.
    let j = i + 1;
    let ok = false;
    let escaped = false;
    while (j < s.length) {
      const d = s[j]!;
      if (d === '"') {
        ok = true;
        break;
      }
      if (d === '\n' || d === '\r') break;
      if (d === '\\') {
        const e = jsonEscape(s, j);
        if (!e) break;
        escaped = true;
        j = e.last + 1;
        continue;
      }
      j++;
    }
    if (!ok) {
      // Not a string: the quote is text, and what follows is outside strings. (There is no quote between here and where
      // the string failed, so this rescans nothing twice.)
      i++;
      continue;
    }
    if (!escaped) {
      i = j + 1; // a plain string: kept as written, quotes and all
      continue;
    }
    // Its decoded contents in its place, quotes removed.
    copy(copied, i);
    let run = i + 1;
    for (let k = i + 1; k < j; ) {
      if (s[k] !== '\\') {
        k++;
        continue;
      }
      const e = jsonEscape(s, k)!;
      copy(run, k);
      put(e.ch, k, e.last);
      k = run = e.last + 1;
    }
    copy(run, j);
    copied = i = j + 1;
    changed = true;
  }
  if (!changed) return null;
  copy(copied, s.length);
  return { text: parts.join(''), from: from.subarray(0, n), to: to.subarray(0, n) };
}

const isWord = (c: string | undefined) => {
  if (c === undefined) return false;
  const n = c.charCodeAt(0);
  return (n >= 48 && n <= 57) || (n >= 65 && n <= 90) || (n >= 97 && n <= 122) || n === 95;
};

/**
 * Whitespace a language may put around an operator or between parts of a value: JavaScript's (Unicode spaces, the BOM)
 * and U+0085, the same set as the collector's. Shell words still stop only at ASCII (isShellStop).
 */
const isGapSpace = (c: string | undefined) => c !== undefined && (/\s/.test(c) || c === '\u0085');
/** A line break (LF, CR, NEL, U+2028, U+2029). */
const isLineBreak = (c: string | undefined) => c !== undefined && '\n\r\u0085\u2028\u2029'.includes(c);
/** Whitespace that isn't a line break. */
const isLineSpace = (c: string | undefined) => isGapSpace(c) && !isLineBreak(c);

/** The length of a line continuation at i (\, ` or ^ before a line break), or 0. */
function continuationAt(s: string, i: number): number {
  const c = s[i];
  if (c !== '\\' && c !== '`' && c !== '^') return 0;
  if (s[i + 1] === '\n') return 2;
  return s[i + 1] === '\r' && s[i + 2] === '\n' ? 3 : 0;
}

/** Past a gap: whitespace, line breaks and line continuations, to its end. */
function skipGap(s: string, i: number): number {
  while (i < s.length) {
    if (isGapSpace(s[i])) i++;
    else if (continuationAt(s, i)) i += continuationAt(s, i);
    else break;
  }
  return i;
}

/** Operators, longest first. */
const OPERATORS = ['!==', '===', '&&=', '??=', '||=', '+=', '.=', '|=', '?=', '==', '!=', ':=', '=>', '=', ':'];

/** Past an assignment or comparison operator at i, or -1 (a lone : only, not ::). */
function operatorEnd(s: string, i: number): number {
  for (const op of OPERATORS) {
    if (!s.startsWith(op, i)) continue;
    if (op === ':' && s[i + 1] === ':') return -1;
    return i + op.length;
  }
  return -1;
}

/** Past a type (string, Optional[str], Map<K, V>, *T), bounded, on one line; i itself if there is none. */
function skipType(s: string, i: number): number {
  if (!/[A-Za-z_*[(]/.test(s[i] ?? '')) return i;
  const stop = Math.min(s.length, i + MAX_TYPE);
  let j = i;
  while (j < stop && /[\w.<>[\]|?,* ()]/.test(s[j]!)) j++;
  return j;
}

/**
 * A quoted value from the opening delimiter at `open` to its closer, read one way: `bs` (a backslash escapes the next
 * character), `doubled` (the delimiter doubled is one of it), `tick` (a backtick escapes the next character). With no
 * closer before `limit`, everything up to it (fail-closed: the limit is the text's end unless a caller bounds its look).
 */
function readQuoted(s: string, open: number, q: string, bs: boolean, doubled: boolean, tick: boolean, quoting: Quoting, limit = s.length): Reading {
  const start = open + 1;
  for (let i = start; i < limit; ) {
    const c = s[i]!;
    if ((bs && c === '\\') || (tick && c === '`')) {
      i += 2;
      continue;
    }
    if (c === q) {
      if (doubled && s[i + 1] === q) {
        i += 2;
        continue;
      }
      return { start, end: i, quoting, after: i + 1 };
    }
    i++;
  }
  return { start, end: limit, quoting, after: limit };
}

/** A value in three quotes (""" or '''), backslash escapes read, to its closing three; fail-closed as readQuoted. */
function readTriple(s: string, open: number, q: string, limit = s.length): Reading {
  const start = open + 3;
  for (let i = start; i < limit; ) {
    if (s[i] === '\\') {
      i += 2;
      continue;
    }
    if (s[i] === q && s[i + 1] === q && s[i + 2] === q) return { start, end: i, quoting: 'literal', after: i + 3 };
    i++;
  }
  return { start, end: Math.max(start, limit), quoting: 'literal', after: limit };
}

/** The language an interpolated string's expressions are written in: their comments, line ends and nested literals. */
type Lang = 'js' | 'cs' | 'py';
/**
 * A string in readInterpolated's stack: its opener, quote, style, escapes (doubled: "" is a quote, no backslash
 * escapes), triple quotes, raw closer (C# $"""…""": no escapes, closed by its quote run, `braces` braces open an
 * expression), and the language of its expressions.
 */
type StrFrame = {
  str: true;
  open: number;
  q: string;
  style: 'template' | 'brace';
  doubled: boolean;
  triple: boolean;
  closer: string | null;
  braces: number;
  lang: Lang;
};
/** An expression inside an interpolation: its brace depth, how many braces close it, and its last significant character. */
type ExprFrame = {
  str: false;
  depth: number;
  braces: number;
  lang: Lang;
  /** The last significant character ('' at the start; ')' after a literal or regex: an operand). */
  prev: string;
  /** The last word token, whether it followed a . (a property, never a keyword), and the index after it. */
  word: string;
  /** The word token before it (for await (…): await after for). */
  before: string;
  prop: boolean;
  at: number;
  /** Open parentheses: whether each opened a control statement's header (if, while, for, with). */
  parens: boolean[];
};

/** Keywords whose parenthesised header a statement (and so possibly a regex) follows: if (x) /re/.test(y). */
const CONTROL_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

/** A string frame's identity in LayerContext.interpEnd. */
const frameKey = (f: StrFrame) => `${f.open}:${f.style}:${+f.doubled}:${+f.triple}:${f.closer?.length ?? 0}`;

/** The frame an interpolated literal opens (`lang`: the language around it, for literals that don't say). */
const frameOf = (lit: Literal, lang: Lang): StrFrame => ({
  str: true,
  open: lit.open,
  q: lit.q,
  style: lit.interp!,
  doubled: lit.mode === 'doubled',
  triple: lit.mode === 'triple',
  closer: lit.mode === 'closer' ? lit.closer : null,
  braces: lit.braces ?? 1,
  lang: lit.q === '`' ? 'js' : (lit.lang ?? lang),
});

/** What ends a line (and a line comment) in each language: JavaScript LF CR U+2028 U+2029; Python LF CR; C# also NEL. */
const LINE_ENDS: Record<Lang, string> = { js: '\n\r\u2028\u2029', py: '\n\r', cs: '\n\r\u0085\u2028\u2029' };

/** Characters after which a / in JavaScript starts a regex literal rather than dividing (/ itself: a division's). */
const REGEX_AFTER = '(,=:[!&|?{;+-*%<>~^/';

/** Keywords after which a / in JavaScript starts a regex literal (return /x/, typeof /x/…): never names. */
// (Not of, await, yield or let: each is an ordinary name somewhere, const of = 2; of / 2 divides. A / after one is read
// both ways, as after any name.)
const REGEX_KEYWORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else']);

/**
 * What a / in a JavaScript expression starts, by the significant token before it (tracked forward, so comments and
 * whitespace between don't matter): a regex after an operator, opening punctuation, a statement's end (a control header's
 * closing parenthesis), the start, or a keyword that is never a name; a division after an operand (a literal, a regex, a
 * number, a property, a call's or group's closing parenthesis); either after a name, a closing brace, ! or >, which only a
 * parser could tell apart (of in a for-of header or a variable named of; a block's } or a function expression's), so
 * readInterpolated reads both.
 */
function slashStarts(e: ExprFrame): 'regex' | 'divide' | 'either' {
  // ! is not (!/x/.test(y)) or, in TypeScript, a non-null assertion ending an operand (n! / 2); > compares or ends an arrow
  // (x > /a/.source, () => /a/) or, in TypeScript, closes a type's arguments (n as T<number> / 2): both.
  if (e.prev === '}' || e.prev === '!' || e.prev === '>') return 'either';
  if (e.prev === '' || REGEX_AFTER.includes(e.prev)) return 'regex';
  if (!isIdent(e.prev) || e.prop || /[0-9]/.test(e.word[0] ?? '')) return 'divide';
  return REGEX_KEYWORDS.has(e.word) ? 'regex' : 'either';
}

/** Ambiguous slashes read both ways per layer (each reading goes on to the string's end); past them, fail-closed. */
const FORK_LIMIT = 32;

/**
 * A character of a JavaScript identifier, as far as telling keywords apart goes: letters, digits, _ and $, the # of a
 * private name, a Unicode escape (\u{24}return: recorded as \), and anything non-ASCII (Unicode letters): this.#return and
 * πfor are names, not return and for.
 */
const isIdent = (c: string | undefined) => c !== undefined && (isWord(c) || c === '$' || c === '#' || c === '\\' || c.charCodeAt(0) >= 0x80);

/** A significant character c at i in an expression: its last character, and its word token. */
function significant(e: ExprFrame, c: string, i: number): void {
  // x++ / x--: the operator ends an operand, so a / after it divides.
  if ((c === '+' || c === '-') && e.prev === c && e.at === i) c = ')';
  if (isIdent(c)) {
    if (isIdent(e.prev) && e.at === i) e.word = e.word.length < 16 ? e.word + c : `${e.word.slice(0, 15)}~`;
    else {
      // The word before counts only when it is the significant token just before this one (only whitespace or comments
      // between) and not a property: obj.for; await (x) isn't for await.
      e.before = isIdent(e.prev) && !e.prop ? e.word : '';
      e.word = c;
      e.prop = e.prev === '.';
    }
  }
  e.prev = c;
  e.at = i + 1;
}

/** A new expression frame. */
const exprFrame = (braces: number, lang: Lang): ExprFrame => ({ str: false, depth: 0, braces, lang, prev: '', word: '', before: '', prop: false, at: -1, parens: [] });

/**
 * The end of a JavaScript regex literal opened at i (escapes and [classes] read): its closing /, -1 if it doesn't close
 * on its line, or -2 when the layer's regex budget is spent (a failed regex can be retried from every / after it: the
 * budget keeps that linear; past it, the caller reads the string as unclosed, fail-closed).
 */
function regexEnd(s: string, i: number, limit: number, ctx: LayerContext): number {
  if (ctx.regexWork > 4 * s.length + 4096) return -2;
  let inClass = false;
  let j = i + 1;
  try {
    for (; j < limit; j++) {
      const c = s[j]!;
      if (c === '\\') j++;
      else if (c === '[') inClass = true;
      else if (c === ']') inClass = false;
      else if (c === '/' && !inClass) return j;
      else if ('\n\r\u2028\u2029'.includes(c)) return -1;
    }
    return -1;
  } finally {
    ctx.regexWork += j - i;
  }
}

/**
 * A string with interpolations read whole: JavaScript templates (`…${expr}…`), Python f-strings (f"…{expr}…",
 * f"""…"""), C# $"…{expr}…", $@"…" (verbatim) and $$"""…{{expr}}…""" (raw: as many braces as dollars). Inside an
 * expression: nested literals of every kind its language has, read their own way (interpolated ones as frames of their
 * own); comments as that language writes them and ends them (// and /* *\/ in JavaScript and C#, # in Python); and in
 * JavaScript regex literals. One pass with a stack; every frame's end is kept per layer (interpEnd), so a later site at
 * a nested string, or a nested string met again, isn't read twice. A / that may be a division or a regex (slashStarts) is
 * read both ways and the further end kept. Fail-closed as readQuoted.
 */
function readInterpolated(s: string, lit: Literal, ctx: LayerContext, limit = s.length): Reading {
  const outer = frameOf(lit, 'py');
  const width = outer.closer ? outer.closer.length : outer.triple ? 3 : 1;
  const start = lit.start;
  const done = (end: number): Reading =>
    end >= limit ? { start: Math.min(start, limit), end: limit, quoting: lit.quoting, after: limit } : { start, end, quoting: lit.quoting, after: end + width };
  const known = ctx.interpEnd.get(frameKey(outer));
  if (known !== undefined) return done(known);
  return done(interpRun(s, outer, ctx, limit, [], outer, start));
}

/** A frame for the other reading of an ambiguous / (string frames never change, so are shared). */
const copyFrame = (f: StrFrame | ExprFrame): StrFrame | ExprFrame => (f.str ? f : { ...f, parens: [...f.parens] });

/** Where a string frame ends: the furthest any reading found. */
function endAt(ctx: LayerContext, f: StrFrame, i: number): void {
  const k = frameKey(f);
  ctx.interpEnd.set(k, Math.max(ctx.interpEnd.get(k) ?? -1, i));
}

/**
 * readInterpolated's reader from a state (the frames below `top`, and `top`) at i: where the outer string closes, or limit
 * (unclosed). At an ambiguous / the division is read by a call of its own on a copy of the state, the regex here, and the
 * further end returned.
 */
function interpRun(s: string, outer: StrFrame, ctx: LayerContext, limit: number, stack: (StrFrame | ExprFrame)[], top: StrFrame | ExprFrame, i: number): number {
  let further = -1;
  while (i < limit) {
    const c = s[i]!;
    if (top.str) {
      const f: StrFrame = top;
      if (f.closer && c === '"') {
        // A raw string's quote run, measured once: shorter than the closer, it's all content.
        let run = 1;
        while (s[i + run] === '"') run++;
        if (run < f.closer.length) {
          i += run;
          continue;
        }
      }
      const closes = f.closer ? c === '"' : c === f.q && !(f.doubled && s[i + 1] === f.q) && (!f.triple || (s[i + 1] === f.q && s[i + 2] === f.q));
      if (closes) {
        endAt(ctx, f, i);
        if (f === outer) return Math.max(further, i);
        top = stack.pop()!;
        i += f.closer ? f.closer.length : f.triple ? 3 : 1;
      } else if (!f.closer && !f.doubled && c === '\\') i += f.lang === 'py' && f.style === 'brace' && s[i + 1] === '{' ? 1 : 2; // Python: \{ still interpolates
      else if (f.doubled && c === f.q) i += 2;
      else if (f.style === 'template' && c === '$' && s[i + 1] === '{') {
        stack.push(f);
        top = exprFrame(1, f.lang);
        i += 2;
      } else if (f.style === 'brace' && c === '{') {
        let run = 1;
        while (s[i + run] === '{') run++;
        // One brace opens an expression ({{ is a literal one); in a raw string, `braces` of them do (more are literal).
        if (f.closer ? run >= f.braces : run === 1 || run % 2 === 1) {
          stack.push(f);
          top = exprFrame(f.closer ? f.braces : 1, f.lang);
        }
        i += run;
      } else i++;
      continue;
    }
    const e: ExprFrame = top;
    if (isGapSpace(c)) {
      i++;
      continue;
    }
    if (e.lang !== 'py' && c === '/' && s[i + 1] === '*') {
      const k = ctx.closerAt('*/', i + 2);
      i = k === -1 ? limit : k + 2;
      continue;
    }
    if ((e.lang !== 'py' && c === '/' && s[i + 1] === '/') || (e.lang === 'py' && c === '#')) {
      i = ctx.lineEnd(i, e.lang);
      continue;
    }
    const slash = e.lang === 'js' && c === '/' ? slashStarts(e) : 'divide';
    if (slash !== 'divide') {
      const k = regexEnd(s, i, limit, ctx);
      // The regex budget, or the ways to read ambiguous slashes, spent: unclosed from here (and every open frame recorded
      // so, below).
      if (k === -2 || (k !== -1 && slash === 'either' && ++ctx.forks > FORK_LIMIT)) {
        i = limit;
        continue;
      }
      if (k !== -1) {
        if (slash === 'either') {
          // A division too: read on from here on a copy of the state.
          const other = copyFrame(e) as ExprFrame;
          significant(other, c, i);
          further = Math.max(further, interpRun(s, outer, ctx, limit, stack.map(copyFrame), other, i + 1));
        }
        significant(e, ')', k);
        i = k + 1;
        continue;
      }
    }
    if (e.lang === 'js' && c === '\\' && s[i + 1] === 'u') {
      // A Unicode escape inside an identifier (\u{24}return, $return): part of the word, braces and all.
      // \u{…} takes every hex digit (leading zeros too) and its closing brace; \uXXXX four.
      let end = i + 6;
      if (s[i + 2] === '{') {
        end = i + 3;
        while (end < limit && /[0-9a-fA-F]/.test(s[end]!)) end++;
        if (s[end] === '}') end++;
      }
      significant(e, '\\', i);
      e.at = Math.min(end, limit);
      i = Math.min(end, limit);
      continue;
    }
    if (c === '{') {
      e.depth++;
      significant(e, c, i);
      i++;
      continue;
    }
    if (c === '}') {
      if (e.depth > 0) {
        e.depth--;
        // A block's } ends a statement (a regex may follow), a function expression's or an object's an operand (a / divides):
        // which, slashStarts doesn't guess.
        significant(e, '}', i);
        i++;
      } else {
        // The run of closing braces, measured once: as many as the string needs close the expression.
        let run = 1;
        while (run < e.braces && s[i + run] === '}') run++;
        if (run >= e.braces) top = stack.pop()!;
        i += run;
      }
      continue;
    }
    if (c === '(') {
      e.parens.push(isIdent(e.prev) && !e.prop && (CONTROL_KEYWORDS.has(e.word) || (e.word === 'await' && e.before === 'for')));
      significant(e, c, i);
      i++;
      continue;
    }
    if (c === ')') {
      // The end of a control statement's header is followed by a statement, where a regex can start.
      significant(e, e.parens.pop() ? ';' : ')', i);
      i++;
      continue;
    }
    // A nested literal: quotes in every language, backticks in JavaScript, C#'s $ and @ forms, Python's prefixes.
    const opens =
      c === '"' || c === "'" || (c === '`' && e.lang === 'js') || (e.lang === 'cs' && (c === '$' || c === '@')) || (e.lang === 'py' && isWord(c) && !isWord(s[i - 1]));
    const inner = opens ? literalAt(s, i) : null;
    if (opens && !inner && (c === '$' || c === '@')) {
      // Not a C# literal: past the whole $/@ run at once (literalAt read it all).
      while (s[i] === '$' || s[i] === '@') i++;
      significant(e, ')', i - 1);
      continue;
    }
    if (inner) {
      significant(e, ')', i);
      if (inner.interp) {
        const f = frameOf(inner, e.lang);
        const k = ctx.interpEnd.get(frameKey(f));
        const w = f.closer ? f.closer.length : f.triple ? 3 : 1;
        if (k !== undefined) i = k >= s.length ? limit : k + w;
        else {
          stack.push(e);
          top = f;
          i = inner.start;
        }
      } else {
        const r = inner.mode === 'plain' ? readQuoted(s, inner.open, inner.q, true, false, false, 'literal', limit) : readLiteral(s, inner, ctx, limit);
        i = r.end >= limit ? limit : (r.after ?? r.end + 1);
      }
      continue;
    }
    significant(e, c, i);
    i++;
  }
  // Unclosed: when the look reached the text's end, every string still open stays unclosed.
  if (limit === s.length) for (const f of [...stack, top]) if (f.str) endAt(ctx, f, s.length);
  return limit;
}

/** Where a shell word ends outside quotes: ASCII whitespace or a control character, and , } ] (as the collector). */
const isShellStop = (c: string) => ' \t\r\n\f\v;&|()<>,}]'.includes(c);

/**
 * For each index inside a quoted string, the index of its closing quote; -1 elsewhere. Strings are read the way a shell
 * reads them, which also reads JSON's: '…' with no escapes, "…" and $'…' with backslash escapes; a backslash outside
 * escapes the next character; a quote with no closer is text.
 */
function quoteCloses(s: string): Int32Array {
  const a = new Int32Array(s.length).fill(-1);
  for (let i = 0; i < s.length; ) {
    const c = s[i]!;
    if (c === '\\') {
      i += 2;
      continue;
    }
    const ansi = c === '$' && s[i + 1] === "'";
    if (c !== '"' && c !== "'" && !ansi) {
      i++;
      continue;
    }
    const open = ansi ? i + 1 : i;
    const q = s[open]!;
    const bs = q === '"' || ansi;
    let j = open + 1;
    while (j < s.length && s[j] !== q) j += bs && s[j] === '\\' ? 2 : 1;
    if (j >= s.length) {
      i = open + 1;
      continue;
    }
    a.fill(j, open + 1, j);
    i = j + 1;
  }
  return a;
}

/** Joined contents are kept to this length; longer is marked, so it can't pass as a placeholder or a marker. */
const MAX_CONTENT = 512;
const OVERFLOW = '\u0000';

/** Accumulates a value's joined contents, up to MAX_CONTENT. */
class Content {
  private text = '';
  private over = false;
  add(t: string) {
    if (this.over) return;
    if (this.text.length + t.length > MAX_CONTENT) this.over = true;
    else this.text += t;
  }
  /** The contents (OVERFLOW when they went past the limit; `ifEmpty` when there are none). */
  value(ifEmpty = ''): string {
    return this.over ? OVERFLOW : this.text || ifEmpty;
  }
  get empty() {
    return !this.over && !this.text;
  }
}

/**
 * The whole shell word from v when segments run together (''"x", "a"'b'c, $'x'"y", pre"x", pre" x"): its span and its
 * segments' contents joined. Null for a single segment (the other readings, or the unquoted rule, have it). When v is
 * inside a quoted string (quoteCloses), that string's closing quote ends the word if a shell stop (or :, or the end)
 * follows it: it closes the string the word sits in, not a segment. Fail-closed: an unclosed segment takes the rest of
 * the text. Linear over a layer: a word that reaches a segment an earlier word took ends where that word ended, and a
 * word starting inside the last unquoted run read skips to that run's end.
 */
function readShellWord(s: string, v: number, ctx: LayerContext): Reading | null {
  let i = v;
  let segments = 0;
  const content = new Content();
  const outer = ctx.closes()[v] ?? -1;
  const openers: number[] = [];
  const done = (end: number, unclosed = false): Reading | null => {
    if (segments < 2 && !(unclosed && !content.empty)) return null;
    for (const o of openers) ctx.wordEnd.set(o, end);
    return { start: v, end, quoting: 'literal', content: content.value('x'), after: end };
  };
  while (i < s.length && !isShellStop(s[i]!)) {
    const c = s[i]!;
    if (c === "'" || c === '"' || (c === '$' && s[i + 1] === "'")) {
      const open = c === '$' ? i + 1 : i;
      if (open === outer && (open + 1 >= s.length || isShellStop(s[open + 1]!) || s[open + 1] === ':')) break;
      const earlier = ctx.wordEnd.get(open);
      if (earlier !== undefined) {
        // An earlier word read on from here: its reading holds the rest.
        segments += 2;
        content.add('x');
        return done(earlier);
      }
      openers.push(open);
      const q = s[open]!;
      const bs = q === '"' || c === '$';
      let j = open + 1;
      for (; j < s.length; j++) {
        if (bs && s[j] === '\\') {
          content.add(s[j + 1] ?? '');
          j++;
          continue;
        }
        if (s[j] === q) break;
        content.add(s[j]!);
      }
      segments++;
      if (j >= s.length) return done(s.length, true);
      i = j + 1;
    } else {
      // An unquoted run (a backslash escapes the next character).
      segments++;
      if (i >= ctx.run.start && i < ctx.run.end) {
        content.add('x');
        i = ctx.run.end;
        continue;
      }
      const runStart = i;
      while (i < s.length && !isShellStop(s[i]!) && s[i] !== "'" && s[i] !== '"' && !(s[i] === '$' && s[i + 1] === "'")) {
        if (s[i] === '\\' && i + 1 < s.length) i++;
        content.add(s[i]!);
        i++;
      }
      ctx.run = { start: runStart, end: Math.min(i, s.length) };
    }
  }
  return done(Math.min(i, s.length));
}

/**
 * A string literal: its opening quote, where its contents start, and how it is read:
 *  - `plain`: an unprefixed "…" or '…', read both the backslash way and PowerShell's way ("" doubled, `x), the longer kept;
 *  - `bs`: backslash escapes; `doubled`: a doubled quote is one (verbatim @"…"); `triple`: three quotes;
 *  - `closer`: to its own closer, no escapes (Rust r#"…"#, C++ R"d(…)d", C# raw """"…"""" / $$"""…"""); with
 *    `fallbackTriple`, read as triple-quoted when that closer never comes (Python's """""" is an empty string);
 *  - `here`: a PowerShell here-string (@'⏎ … ⏎'@), from the line break at `nl`;
 *  - `interp`: a template or brace-interpolated string, read with its expressions (readInterpolated).
 * `raw` marks raw prefixes (r R), read with no escapes too; `noEscape` (a backtick) is also read as a Go raw string.
 */
interface Literal {
  open: number;
  start: number;
  q: string;
  mode: 'plain' | 'bs' | 'doubled' | 'triple' | 'closer' | 'here';
  closer: string;
  fallbackTriple?: boolean;
  nl?: number;
  interp?: 'template' | 'brace';
  /** The language of an interpolated string's expressions (templates are JavaScript's). */
  lang?: Lang;
  /** How many braces open an expression in a C# interpolated raw string (its count of $). */
  braces?: number;
  raw: boolean;
  quoting: Quoting;
}

/** Literal prefixes: Python's (r f b u), C/C++'s (u8 u U L R), Rust's (b r c, and r#…#, up to 255 hashes), two at most. */
const LITERAL_START = /^((?:u8|[rRbBuUfFLcC]){0,2})(#{0,255})(["'])/;

/** The line break a here-string opener's quote at q is followed by (after spaces and a CR), or -1. */
function hereBreak(s: string, q: number): number {
  let j = q + 1;
  while (s[j] === ' ' || s[j] === '\t') j++;
  if (s[j] === '\r') j++;
  return s[j] === '\n' ? j : -1;
}

/** The string literal at i, or null. */
function literalAt(s: string, i: number): Literal | null {
  const c = s[i];
  if (c === '`') return { open: i, start: i + 1, q: '`', mode: 'bs', closer: '`', interp: 'template', raw: false, quoting: 'template' };
  if (c === '$' && s[i + 1] === "'") return { open: i + 1, start: i + 2, q: "'", mode: 'bs', closer: "'", raw: false, quoting: 'literal' };
  if (c === '$' || c === '@') {
    // C#: $"…{x}…", @"…" / $@"…" / @$"…" verbatim, $…"""…""" raw (any number of $ and quotes); PowerShell @'⏎…⏎'@.
    let j = i;
    let d1 = 0;
    for (; s[j] === '$'; j++) d1++;
    const at = s[j] === '@';
    if (at) j++;
    let d2 = 0;
    for (; s[j] === '$'; j++) d2++;
    if (at && d1 && d2) return null;
    const q = s[j];
    if (q !== '"' && q !== "'") return null;
    if (at && !d1 && !d2) {
      const nl = hereBreak(s, j);
      if (nl !== -1) return { open: j, start: nl + 1, q, mode: 'here', closer: `\n${q}@`, nl, raw: q === "'", quoting: q === '"' ? 'expanding' : 'literal' };
    }
    if (q !== '"') return null;
    if (at) return { open: j, start: j + 1, q, mode: 'doubled', closer: q, ...(d1 || d2 ? { interp: 'brace' as const, lang: 'cs' as const } : {}), raw: true, quoting: 'literal' };
    let n = 0;
    while (s[j + n] === '"') n++;
    if (n >= 3) return { open: j, start: j + n, q, mode: 'closer', closer: q.repeat(n), interp: 'brace', lang: 'cs', braces: d1, raw: true, quoting: 'literal' };
    return { open: j, start: j + 1, q, mode: 'bs', closer: q, interp: 'brace', lang: 'cs', raw: false, quoting: 'literal' };
  }
  if (c === undefined || !'"\'rRbBuUfFLcC'.includes(c)) return null;
  const m = LITERAL_START.exec(s.slice(i, i + 262));
  if (!m) return null;
  const pre = m[1]!;
  const hashes = m[2]!;
  const q = m[3]!;
  const open = i + pre.length + hashes.length;
  const raw = /r/i.test(pre);
  const quoting: Quoting = pre || q === "'" ? 'literal' : 'expanding';
  const fString = /f/i.test(pre) ? { interp: 'brace' as const, lang: 'py' as const } : {};
  if (hashes) return raw && q === '"' ? { open, start: open + 1, q, mode: 'closer', closer: q + hashes, raw, quoting } : null;
  if (q === '"' && pre.endsWith('R')) {
    const d = /^[^()\\ \t\r\n\f\v"]{0,16}\(/.exec(s.slice(open + 1, open + 19));
    if (d) return { open, start: open + 1 + d[0].length, q, mode: 'closer', closer: `)${d[0].slice(0, -1)}"`, raw, quoting };
  }
  if (s[open + 1] === q && s[open + 2] === q) {
    // Unprefixed, four quotes or more open a C# raw string (closed by as many), or Python's triple-quoted one when no
    // such closer comes; prefixed, or three, a triple-quoted one.
    let n = 3;
    while (!pre && q === '"' && s[open + n] === q) n++;
    if (n > 3) return { open, start: open + n, q, mode: 'closer', closer: q.repeat(n), fallbackTriple: true, raw: true, quoting: 'literal' };
    return { open, start: open + 3, q, mode: 'triple', closer: q.repeat(3), ...fString, raw, quoting: 'literal' };
  }
  return { open, start: open + 1, q, mode: pre ? 'bs' : 'plain', closer: q, ...fString, raw, quoting };
}

/** A literal read its own way (see Literal); `limit` bounds the look (fail-closed to it). */
function readLiteral(s: string, lit: Literal, ctx: LayerContext, limit = s.length): Reading {
  if (lit.interp) {
    const r = readInterpolated(s, lit, ctx, limit);
    if (lit.q === '`' && r.end >= limit) {
      // An unclosed template whose backticks close as a Go raw string (no escapes, no ${ before the close): it is one.
      const g = readQuoted(s, lit.open, '`', false, false, false, 'literal', limit);
      if (g.end < limit && !s.slice(g.start, g.end).includes('${')) return g;
    }
    return r;
  }
  switch (lit.mode) {
    case 'closer': {
      const k = ctx.closerAt(lit.closer, lit.start);
      if (k !== -1 && k + lit.closer.length <= limit) return { start: lit.start, end: k, quoting: lit.quoting, after: k + lit.closer.length };
      if (lit.fallbackTriple) return readTriple(s, lit.open, lit.q, limit);
      return { start: Math.min(lit.start, limit), end: limit, quoting: lit.quoting, after: limit };
    }
    case 'here': {
      // The opener's own line break may close it at once (an empty here-string): the closer search starts there.
      const k = ctx.closers(lit.q)[lit.nl!]!;
      if (k === -1 || k + 3 > limit) return { start: Math.min(lit.start, limit), end: limit, quoting: lit.quoting, after: limit };
      const end = k > lit.start && s[k - 1] === '\r' ? k - 1 : k;
      return { start: lit.start, end: Math.max(end, lit.start), quoting: lit.quoting, after: k + 3 };
    }
    case 'triple':
      return readTriple(s, lit.open, lit.q, limit);
    case 'doubled':
      return readQuoted(s, lit.open, lit.q, false, true, false, lit.quoting, limit);
    case 'plain': {
      const a = readQuoted(s, lit.open, lit.q, true, false, false, lit.quoting, limit);
      const b = readQuoted(s, lit.open, lit.q, false, true, lit.q === '"', lit.quoting, limit);
      return b.end > a.end ? b : a;
    }
  }
  return readQuoted(s, lit.open, lit.q, true, false, false, lit.quoting, limit);
}

/** Where line comments may sit in a gap: nowhere, // only (after an operator), or # and // (in a joined value). */
type CommentLines = 0 | 1 | 2;

/**
 * Past what may sit between two parts of one value: gaps (LayerContext.gap), one concatenation operator (+ . ..), and
 * after the operator a // comment. `joins` (in parentheses, or a C declaration) allows # and // comments throughout.
 * `broke` says a line break was crossed.
 */
function skipJoin(s: string, k: number, joins: boolean, ctx: LayerContext, op = true): { k: number; ops: number; broke: boolean } {
  let g = ctx.gap(k, joins ? 2 : 0);
  let broke = g.broke;
  let ops = 0;
  if (op && (s[g.k] === '+' || s[g.k] === '.')) {
    const after = g.k + (s.startsWith('..', g.k) ? 2 : 1);
    ops = 1;
    g = ctx.gap(after, joins ? 2 : 1);
    // Right after an operator a # can't start a value: it starts a comment (PowerShell: '' + # note⏎ 'x').
    if (s[g.k] === '#') g = ctx.gap(after, 2);
    broke ||= g.broke;
  }
  return { k: g.k, ops, broke };
}

/**
 * Adjacent or concatenated string literals read as one value ("a" "b", r"" "x", "" + "x", `` + "x", 'a' . 'b',
 * "a" /* c *\/ "b", "" + @'⏎…⏎'@): from the first literal at v through every literal that follows. A bare line break
 * (no operator) joins two literals only where `joins` says the value goes on past it (in parentheses, or a C
 * declaration's initialiser); elsewhere the next line is a statement of its own (Python). Null for a single literal. A
 * literal an earlier chain in this layer already read ends the chain (that chain's reading holds the rest), so each
 * literal is read once.
 */
function readAdjacent(s: string, v: number, ctx: LayerContext, joins: boolean): Reading | null {
  let lit = literalAt(s, v);
  let end = v;
  let count = 0;
  // Parentheses entered after an operator and not yet closed: inside them a line break (and a # or // comment before
  // it) goes on with the value, as in parentheses anywhere (Python: "" + (""⏎"x")).
  let depth = 0;
  const content = new Content();
  while (lit && !ctx.seen.has(lit.open)) {
    ctx.seen.add(lit.open);
    const r = readLiteral(s, lit, ctx);
    content.add(s.slice(r.start, Math.min(r.end, r.start + MAX_CONTENT + 1)));
    count++;
    end = Math.min(s.length, r.after ?? r.end);
    if (r.end >= s.length) break;
    // Past the parentheses an operand closes (("") + "x"): the chain goes on only if an operator follows them.
    let after = end;
    for (let g = ctx.gap(after, depth > 0 || joins ? 2 : 0).k; s[g] === ')'; g = ctx.gap(after, depth > 0 || joins ? 2 : 0).k) {
      after = g + 1;
      if (depth > 0) depth--;
    }
    const j = skipJoin(s, after, joins || depth > 0, ctx);
    if (after !== end && j.ops === 0 && depth === 0) break;
    // A letter right after a closing quote is a word, not a literal's prefix.
    if (j.k === end && /[\w#$@]/.test(s[j.k] ?? '')) break;
    if (j.broke && !(joins || depth > 0) && j.ops === 0) break;
    // An operand in parentheses ("" + ("x")): into them.
    let k = j.k;
    // and past PowerShell casts on one ('' + [string]'x', '' + [string]('x')).
    for (;;) {
      if (j.ops > 0 && s[k] === '(') {
        k = skipJoin(s, k + 1, true, ctx, false).k;
        depth++;
      } else if (j.ops > 0 && s[k] === '[' && castEnd(s, k) !== -1) k = ctx.gap(castEnd(s, k), depth > 0 || joins ? 2 : 0).k;
      else break;
    }
    lit = literalAt(s, k);
  }
  return count > 1 ? { start: v, end, quoting: 'literal', content: content.value() } : null;
}

/** Each index's next here-string closer (a line break, then the quote, then @), built once per layer and quote. */
function closerIndex(s: string, q: string): Int32Array {
  const next = new Int32Array(s.length + 1).fill(-1);
  for (let i = s.length - 1; i >= 0; i--) next[i] = s[i] === '\n' && s[i + 1] === q && s[i + 2] === '@' ? i : next[i + 1]!;
  return next;
}

/** The first entry of a sorted list at or after `from`, or -1. */
function firstFrom(list: number[] | undefined, from: number): number {
  if (!list) return -1;
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid]! < from) lo = mid + 1;
    else hi = mid;
  }
  return lo < list.length ? list[lo]! : -1;
}

/**
 * Where raw closers and comment ends are in a layer, indexed once so each search is a binary search: every `*\/` and`n * every PowerShell `#>`; every
 * `"` with the run of # after it (Rust); every run of quotes, by length (C# raw); every `)d"` (C++ raw, by d). The lists
 * hold one entry per # or quote, so they stay linear in the text.
 */
class CloserIndex {
  private comments: number[] = [];
  private psComments: number[] = [];
  private hashes = new Map<number, number[]>();
  private quotes = new Map<number, number[]>();
  private cpp = new Map<string, number[]>();
  constructor(s: string) {
    const add = (m: Map<number, number[]>, n: number, p: number) => {
      let list = m.get(n);
      if (!list) m.set(n, (list = []));
      list.push(p);
    };
    for (let p = s.indexOf('*/'); p !== -1; p = s.indexOf('*/', p + 1)) this.comments.push(p);
    for (let p = s.indexOf('#>'); p !== -1; p = s.indexOf('#>', p + 1)) this.psComments.push(p);
    for (let p = s.indexOf('"'); p !== -1; p = s.indexOf('"', p + 1)) {
      let h = 0;
      while (s[p + 1 + h] === '#') h++;
      for (let n = 1; n <= h; n++) add(this.hashes, n, p);
      if (s[p - 1] !== '"') {
        let n = 1;
        while (s[p + n] === '"') n++;
        for (let m = 3; m <= n; m++) add(this.quotes, m, p);
      }
      for (let b = p - 1; b >= 0 && b >= p - 17; b--) {
        if (s[b] === ')') {
          const d = s.slice(b + 1, p);
          let list = this.cpp.get(d);
          if (!list) this.cpp.set(d, (list = []));
          list.push(b);
          break;
        }
        if (/[()\\ \t\r\n\f\v"]/.test(s[b]!)) break;
      }
    }
  }
  /** The next `closer` at or after `from` (one of the indexed kinds), or -1. */
  at(closer: string, from: number): number {
    if (closer === '*/') return firstFrom(this.comments, from);
    if (closer === '#>') return firstFrom(this.psComments, from);
    if (closer.startsWith(')')) return firstFrom(this.cpp.get(closer.slice(1, -1)), from);
    if (/^"#+$/.test(closer)) return firstFrom(this.hashes.get(closer.length - 1), from);
    if (/^"{3,}$/.test(closer)) return firstFrom(this.quotes.get(closer.length), from);
    return -1;
  }
}

/** Every reading of the value starting at v (one per quoting style its start could open). */
function readings(s: string, v: number, ctx: LayerContext, shellAssignment: boolean, joins: boolean): Reading[] {
  const c = s[v];
  if (c === undefined) return [];
  const out: Reading[] = [];
  // A word that starts unquoted (pre"x") is a shell word only in a shell assignment.
  if (shellAssignment || c === '"' || c === "'" || (c === '$' && s[v + 1] === "'")) {
    const word = readShellWord(s, v, ctx);
    if (word) out.push(word);
  }
  const adjacent = readAdjacent(s, v, ctx, joins);
  if (adjacent) out.push(adjacent);
  if (c === '"' || c === "'") {
    if (s[v + 1] === c && s[v + 2] === c) out.push(readTriple(s, v, c));
    if (c === '"') out.push(readQuoted(s, v, '"', false, true, true, 'expanding'), readQuoted(s, v, '"', true, false, false, 'expanding'));
    else out.push(readQuoted(s, v, "'", false, true, false, 'literal'), readQuoted(s, v, "'", true, true, false, 'literal'));
  }
  // Every other literal (prefixed, C#, template, ANSI-C, raw, here-string) read its own way; a raw one also with no
  // escapes at all (Rust's r"…\"); an f-string also flat.
  const lit = literalAt(s, v);
  if (lit && lit.mode !== 'plain') {
    out.push(readLiteral(s, lit, ctx));
    if (lit.raw && lit.mode === 'bs') out.push(readQuoted(s, lit.open, lit.q, false, false, false, 'literal'));
    if (lit.interp === 'brace' && lit.mode === 'bs') out.push(readQuoted(s, lit.open, lit.q, true, false, false, lit.quoting));
  }
  return out;
}

/** Per-layer state the readings share, so the scan stays linear. */
interface LayerContext {
  /** Here-string closer indexes. */
  closers: (q: string) => Int32Array;
  /** The closing quote of the quoted string around each index (quoteCloses). */
  closes: () => Int32Array;
  /** The next raw closer or comment end from an index (CloserIndex). */
  closerAt: (closer: string, from: number) => number;
  /**
   * Past whitespace, line breaks, continuations, block comments and (per `lines`) line comments from k, and whether a
   * line break was crossed. Memoised: each position is walked once per kind, however many sites reach it.
   */
  gap: (k: number, lines: CommentLines) => { k: number; broke: boolean };
  /** Literals adjacent-literal chains have read. */
  seen: Set<number>;
  /** Where each interpolated string, and each string inside one, ends (s.length: never), by frameKey. */
  interpEnd: Map<string, number>;
  /** Characters regexEnd has scanned in this layer (its budget). */
  regexWork: number;
  /** Characters yamlBlock has scanned in this layer (its budget). */
  yamlWork: number;
  /** The indentation (spaces and tabs) of the line holding position p: every line measured once per layer. */
  indentAt: (p: number) => number;
  /** Ambiguous slashes read both ways in this layer (FORK_LIMIT). */
  forks: number;
  /** The next line break at or after i as `lang` ends lines (LINE_ENDS), or the text's end. */
  lineEnd: (i: number, lang: Lang) => number;
  /** Shell words: each segment opener a word took, and where that word ended; the last unquoted run read. */
  wordEnd: Map<number, number>;
  run: Span;
}

/** Longest annotation read between `name:` and its `=`. */
const MAX_ANNOTATION = 200;

/** For each index, the next index at or after it whose character matches (-1 if none), built in one pass. */
function nextIndex(s: string, match: (c: string) => boolean): Int32Array {
  const next = new Int32Array(s.length + 1).fill(-1);
  for (let i = s.length - 1; i >= 0; i--) next[i] = match(s[i]!) ? i : next[i + 1]!;
  return next;
}

/** A secret word a quoted name ends with, once its escapes are decoded. */
const NAME_END = /(?:api[_-]?key|secret|passw(?:or)?d|token)$/i;
/** A source-language escape that can spell a name: hex, Unicode (short, braced, long, Python's \N{name}), octal. */
const SOURCE_ESCAPE = /\\[xuUN0-7]/;

/** DIGIT ZERO … DIGIT NINE, in Python's \N{…} names. */
const DIGIT_NAMES = ['ZERO', 'ONE', 'TWO', 'THREE', 'FOUR', 'FIVE', 'SIX', 'SEVEN', 'EIGHT', 'NINE'];

/**
 * The character a Python \N{…} name stands for, among those a secret name can be spelled with (ASCII letters, digits,
 * _ and -); names are case-insensitive. Others decode to U+FFFD, which no secret word contains.
 */
function namedCharacter(name: string): string {
  const n = name.trim().toUpperCase().replace(/\s+/g, ' ');
  const letter = /^LATIN (SMALL|CAPITAL) LETTER ([A-Z])$/.exec(n);
  if (letter) return letter[1] === 'SMALL' ? letter[2]!.toLowerCase() : letter[2]!;
  const digit = /^DIGIT ([A-Z]+)$/.exec(n);
  if (digit && DIGIT_NAMES.includes(digit[1]!)) return String(DIGIT_NAMES.indexOf(digit[1]!));
  if (n === 'LOW LINE') return '_';
  if (n === 'HYPHEN-MINUS') return '-';
  return '\ufffd';
}

/**
 * A quoted name's source escapes decoded: \uHHHH, \u{H…}, \UHHHHHHHH, Python's \N{name}, octal, identity escapes (\s is
 * s), line continuations (nothing), and \x with two hex digits (Python, JavaScript) or, `wideHex`, one to four (C#).
 */
function decodeSourceEscapes(t: string, wideHex: boolean): string {
  const x = wideHex ? 'x[0-9a-fA-F]{1,4}' : 'x[0-9a-fA-F]{2}';
  return t.replace(new RegExp(`\\\\(\\r\\n|${x}|u\\{[0-9a-fA-F]{1,6}\\}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|N\\{[^}]{1,100}\\}|[0-7]{1,3}|[\\s\\S])`, 'g'), (_, e: string) => {
    // A backslash before a line break continues the string: nothing.
    if (/^(?:\r\n|[\n\r\u2028\u2029])$/.test(e)) return '';
    if (e.startsWith('N{')) return namedCharacter(e.slice(2, -1));
    let code = -1;
    if (/^x[0-9a-fA-F]/.test(e)) code = parseInt(e.slice(1), 16);
    else if (/^u\{/.test(e)) code = parseInt(e.slice(2, -1), 16);
    else if (/^[uU][0-9a-fA-F]/.test(e)) code = parseInt(e.slice(1), 16);
    else if (/^[0-7]/.test(e)) code = parseInt(e, 8);
    if (code === -1) return e;
    return code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

/**
 * A C or C++ declaration ending where a name starts (char *, const wchar_t *, std::string, auto, NSString *…): its
 * initialiser may be adjacent literals on several lines.
 */
const C_DECLARATION =
  /(?:^|\W)(?:(?:const|static|extern|unsigned|signed|volatile|constexpr|inline|register)\s+)*(?:char|wchar_t|char8_t|char16_t|char32_t|TCHAR|WCHAR|CHAR|gchar|LPSTR|LPCSTR|LPWSTR|LPCWSTR|LPTSTR|LPCTSTR|NSString|auto|(?:std::)?(?:w|u8|u16|u32)?string(?:_view)?)(?:\s+const)?[\s*&]*(?:const[\s*]*)?$/;

/** The value spans of secret settings in one layer's text (layer coordinates, clamped to the text). */
function layerSpans(s: string): Span[] {
  const out: Span[] = [];
  const memoQ = new Map<string, Int32Array>();
  let closes: Int32Array | null = null;
  let index: CloserIndex | null = null;
  let nextEq: Int32Array | null = null;
  let nextBreak: Int32Array | null = null;
  let indents: Int32Array | null = null;
  const lineEnds: Partial<Record<Lang, Int32Array>> = {};
  const gaps: Map<number, { k: number; broke: boolean }>[] = [new Map(), new Map(), new Map()];
  const ctx: LayerContext = {
    closers: (q: string) => {
      let a = memoQ.get(q);
      if (!a) memoQ.set(q, (a = closerIndex(s, q)));
      return a;
    },
    closes: () => (closes ??= quoteCloses(s)),
    closerAt: (closer: string, from: number) => (index ??= new CloserIndex(s)).at(closer, from),
    gap: (k: number, lines: CommentLines) => {
      const memo = gaps[lines]!;
      const walked: number[] = [];
      const breaks: boolean[] = [];
      let p = k;
      let res: { k: number; broke: boolean } | undefined;
      while (!res) {
        const m = memo.get(p);
        if (m) {
          res = m;
          break;
        }
        const c = s[p];
        let next = -1;
        let isBreak = false;
        if (c === undefined) next = -1;
        else if (isGapSpace(c)) {
          next = p + 1;
          isBreak = isLineBreak(c);
        } else if (continuationAt(s, p)) next = p + continuationAt(s, p);
        else if (c === '/' && s[p + 1] === '*') {
          const e = ctx.closerAt('*/', p + 2);
          if (e !== -1) next = e + 2;
        } else if (c === '<' && s[p + 1] === '#') {
          // A PowerShell block comment (<# … #>): anywhere a gap is, before an = or an operator, between literals.
          const e = ctx.closerAt('#>', p + 2);
          if (e !== -1) next = e + 2;
        } else if ((lines >= 1 && c === '/' && s[p + 1] === '/') || (lines === 2 && c === '#')) {
          const b = (nextBreak ??= nextIndex(s, isLineBreak))[p]!;
          next = b === -1 ? s.length : b;
        }
        if (next === -1) {
          res = { k: p, broke: false };
          break;
        }
        walked.push(p);
        breaks.push(isBreak);
        p = next;
      }
      let broke = res.broke;
      for (let w = walked.length - 1; w >= 0; w--) {
        broke ||= breaks[w]!;
        memo.set(walked[w]!, { k: res.k, broke });
      }
      return walked.length ? memo.get(k)! : res;
    },
    seen: new Set(),
    interpEnd: new Map(),
    regexWork: 0,
    yamlWork: 0,
    indentAt: (p: number) => {
      if (!indents) {
        indents = new Int32Array(s.length + 1);
        for (let a = 0; a <= s.length; ) {
          let n = 0;
          while (s[a + n] === ' ' || s[a + n] === '\t') n++;
          let e = a;
          while (e < s.length && !isLineBreak(s[e])) e++;
          indents.fill(n, a, e + 1);
          a = e + 1;
        }
      }
      return indents[Math.min(p, s.length)]!;
    },
    forks: 0,
    lineEnd: (i: number, lang: Lang) => {
      const b = (lineEnds[lang] ??= nextIndex(s, (c) => LINE_ENDS[lang].includes(c)))[i]!;
      return b === -1 ? s.length : b;
    },
    wordEnd: new Map(),
    run: { start: 0, end: 0 },
  };
  // Each value position is read once per way of reading it: many sites converging on one value (through a shared gap)
  // cost one reading, not one each.
  const taken = new Set<string>();
  const take = (v: number, shellAssignment: boolean, joins: boolean) => {
    const key = `${v}:${+shellAssignment}:${+joins}`;
    if (taken.has(key)) return;
    taken.add(key);
    for (const r of readings(s, v, ctx, shellAssignment, joins)) {
      const end = Math.min(r.end, s.length);
      if (end > r.start && quotedValue(r.content ?? s.slice(r.start, end), r.quoting)) out.push({ start: r.start, end });
    }
  };
  // A value, and in parentheses (password = ("a" "b"), PASSWORD=("x"), (((…))), (# c⏎ "x")) or after PowerShell casts
  // ($password = [string]'x', [System.Security.SecureString] ("x")) the value inside or after too.
  // Positions the walk through wrappers has gone on from: many sites reaching one chain of wrappers walk it once.
  const walked = new Set<number>();
  const enter = (v: number, shellAssignment: boolean, joins: boolean) => {
    take(v, shellAssignment, joins);
    // As deep as they go: every step moves forward, each position is read once (take) and walked on from once (walked),
    // so this stays linear.
    for (;;) {
      // Only a wrapper's first character goes on (the common case, a value, stops here at no cost).
      if (s[v] !== '(' && s[v] !== '[' && s[v] !== '<') break;
      if (walked.has(v)) break;
      walked.add(v);
      if (s[v] === '(') take((v = skipJoin(s, v + 1, true, ctx, false).k), false, true);
      else {
        // A cast, or a PowerShell block comment (<# … #>) before the value ($password = [string] <# c #> 'x'), and the gap
        // after either (any white space, line breaks, more comments: the layer's memoised walker).
        const end = s.startsWith('<#', v) ? v : castEnd(s, v);
        const after = end === -1 ? -1 : ctx.gap(end, 0).k;
        if (after === -1 || after === v) break;
        take((v = after), false, true);
      }
    }
  };
  /**
   * After `password:` at v, an annotation (str, Optional[str], "str", Annotated[⏎str, "label"⏎]) and then an assignment:
   * past its =, or -1. Brackets are balanced and quoted parts read whole (inside the bound); a line break, ; , or a
   * comment at the top level, or a comparison, means it isn't one.
   */
  const annotation = (v: number): number => {
    // Most sites have no = within reach: an index answers at once.
    const eq = (nextEq ??= nextIndex(s, (c) => c === '='))[v]!;
    if (eq === -1 || eq - v > MAX_ANNOTATION) return -1;
    const stop = Math.min(s.length, v + MAX_ANNOTATION);
    let depth = 0;
    for (let t = v; t < stop; ) {
      const c = s[t]!;
      const quoted = c === '"' || c === "'" || c === '`';
      const prefixed = !quoted && isWord(c) && !isWord(s[t - 1]) && (isLiteralOpen(s[t + 1]) || (isWord(s[t + 1]) && isLiteralOpen(s[t + 2])));
      if (quoted || prefixed) {
        const lit = literalAt(s, t);
        if (lit) {
          const r = readLiteral(s, lit, ctx, stop);
          if (r.end >= stop) return -1;
          t = r.after ?? r.end + 1;
          continue;
        }
      }
      if ('[({<'.includes(c)) depth++;
      else if (c === '>' && depth > 0 && s[t - 1] !== '=') depth--;
      else if (')]}'.includes(c)) {
        if (--depth < 0) return -1;
      } else if (depth === 0) {
        if (isLineBreak(c) || c === ';' || c === ',' || c === '#' || (c === '/' && s[t + 1] === '/')) return -1;
        if (c === '=') {
          if (t === v || s[t + 1] === '=' || s[t + 1] === '>' || '!<>=:'.includes(s[t - 1]!)) return -1;
          return t + 1;
        }
      }
      t++;
    }
    return -1;
  };
  /** Whether the name starting at `nameStart` is declared C-style (char *password = …): see C_DECLARATION. */
  const cDeclared = (nameStart: number): boolean => {
    let a = nameStart;
    while (a > 0 && nameStart - a < 120 && !isLineBreak(s[a - 1])) a--;
    return C_DECLARATION.test(s.slice(a, nameStart));
  };
  /** A setting whose name runs from `nameStart` to i: its operator, annotation and value. */
  const site = (nameStart: number, i: number) => {
    // Closers a name can have: ${env:X}, $cfg['X'], "X", \"X\" (an escaped quote in a layer not yet decoded).
    for (let k = 0; k < 4 && i < s.length && '}]\'"\\'.includes(s[i]!); k++) i++;
    const beforeGap = i;
    i = ctx.gap(i, 0).k; // const password /* c */ = …
    // C++ direct initialisation of a declared name (std::string password("x"), password{"x"}): the ( or { opens its
    // initialiser.
    if ((s[i] === '(' || s[i] === '{') && cDeclared(nameStart)) {
      enter(skipJoin(s, i + 1, true, ctx, false).k, false, true);
      return;
    }
    let op = operatorEnd(s, i);
    if (op === -1) {
      // var password string = "…": a type, then the operator.
      const t = skipType(s, i);
      if (t === i) return;
      op = operatorEnd(s, ctx.gap(t, 0).k);
      if (op === -1 || s[op - 1] === ':') return;
    }
    // A shell assignment (NAME=value: nothing around the =) reads its whole word; elsewhere comments may come between
    // the operator and the value (password = // c⏎ "…").
    const shellAssignment = s[op - 1] === '=' && op - i === 1 && i === beforeGap && skipGap(s, op) === op;
    const v = shellAssignment ? op : ctx.gap(op, 1).k;
    // password: |⏎  value: a YAML block scalar, the indented lines under it.
    if (s[op - 1] === ':' && (s[v] === '|' || s[v] === '>')) {
      const block = yamlBlock(s, v, ctx.indentAt(nameStart), ctx);
      if (block) {
        out.push(block);
        return;
      }
    }
    // password: <annotation> = "…": the annotation isn't a value; what's assigned is.
    if (s[op - 1] === ':' && op - i === 1) {
      const a = annotation(v);
      if (a !== -1) {
        enter(ctx.gap(a, 1).k, false, false);
        return;
      }
    }
    enter(v, shellAssignment, literalAt(s, v) !== null && cDeclared(nameStart));
    // A shell-style = (nothing around it) may still be a source assignment with a comment right after it
    // (const password=// c⏎"x", password=/* c */'x'): the value past the gap is read too.
    if (shellAssignment && (s[op] === '/' || s[op] === '<')) {
      const past = ctx.gap(op, 1).k;
      if (past !== op) enter(past, false, literalAt(s, past) !== null && cDeclared(nameStart));
    }
    // A # there may also start a comment (PowerShell, Python, Ruby: $password = # note⏎ 'x'): the value past it is read
    // too, with or without spaces around the = ($password=# note⏎'x'). The reading from the # stays (an INI or shell value
    // may start with one).
    if (s[v] === '#') {
      const past = ctx.gap(op, 2).k;
      if (past !== v) enter(past, false, false);
    }
  };
  NAME_WORD.lastIndex = 0;
  for (let m = NAME_WORD.exec(s); m; m = NAME_WORD.exec(s)) {
    const i = m.index + m[0].length;
    if (isWord(s[i])) continue; // password_hint, tokens
    let a = m.index;
    while (a > 0 && m.index - a < 120 && isWord(s[a - 1])) a--;
    site(a, i);
  }
  NAME_WORD.lastIndex = 0;
  // Quoted names spelled with escapes (cfg["pass\x77ord"], 'pa\ssword', "joe's_pass\x0077ord"): a forward pass over the
  // quoted strings (backslash escapes, one line), once for each quote, so a name inside a string of the other quote is
  // found too (node -e 'cfg["pass\x77ord"] = …'); each that holds an escape is decoded both ways it could be.
  for (const c of s.includes('\\') ? ['"', "'"] : []) {
    for (let i = 0; i < s.length; ) {
      if (s[i] === '\\') {
        i += 2;
        continue;
      }
      if (s[i] !== c) {
        i++;
        continue;
      }
      let j = i + 1;
      let escaped = false;
      while (j < s.length && s[j] !== c && !isLineBreak(s[j])) {
        if (s[j] === '\\') {
          escaped = true;
          j += s[j + 1] === '\r' && s[j + 2] === '\n' ? 3 : 2; // a continuation over CRLF too
        } else j++;
      }
      if (s[j] !== c) {
        i++;
        continue;
      }
      if (escaped) {
        const name = s.slice(i + 1, j);
        if (NAME_END.test(decodeSourceEscapes(name, false)) || NAME_END.test(decodeSourceEscapes(name, true))) site(j, j);
      }
      i = j + 1;
    }
  }
  return out;
}

/**
 * Past a PowerShell type literal at v ([string], [System.String], [Collections.Generic.List[string]], [char[]]), or -1 if
 * there is none (the caller walks the gap after it). A type name starts with a letter or _ and holds
 * only name characters, dots, commas, backticks, spaces and balanced brackets, within 200 characters.
 */
function castEnd(s: string, v: number): number {
  if (s[v] !== '[' || !/[A-Za-z_]/.test(s[v + 1] ?? '')) return -1;
  let depth = 0;
  for (let t = v; t < Math.min(s.length, v + 200); t++) {
    const c = s[t]!;
    if (c === '[') depth++;
    else if (c === ']') {
      if (--depth === 0) return t + 1;
    } else if (!/[\w.,` ]/.test(c)) return -1;
  }
  return -1;
}

/**
 * A YAML block scalar's value at v (password: |⏎  line, >-, |2+, a comment after the header, however long): every line
 * after the header indented more than the key's line (`keyIndent`), blank lines inside included, from its first
 * character to the end of its last non-blank line. Any line indented beyond the key counts (an explicit indentation
 * indicator can make the value's later lines less indented than its first). Null if v isn't a block header or nothing
 * is under it. The header's line end comes from the layer's index; the lines from a per-layer budget, past which the
 * rest of the text is the value (fail-closed).
 */
function yamlBlock(s: string, v: number, keyIndent: number, ctx: LayerContext): Span | null {
  const ind = /^[|>](?:[1-9][+-]?|[+-][1-9]?)?/.exec(s.slice(v, v + 3))!;
  let k = v + ind[0].length;
  while (s[k] === ' ' || s[k] === '\t') k++;
  if (k < s.length && s[k] !== '#' && s[k] !== '\n' && s[k] !== '\r') return null;
  const eol = ctx.lineEnd(k, 'py');
  let p = eol >= s.length ? s.length : s[eol] === '\r' && s[eol + 1] === '\n' ? eol + 2 : eol + 1;
  let start = -1;
  let end = -1;
  const budget = 4 * s.length + 4096;
  while (p < s.length) {
    // Spent before this line is even looked at: the rest of the text (fail-closed), at no further cost.
    if (ctx.yamlWork > budget) return { start: start === -1 ? p : start, end: s.length };
    // The line's end from the layer's index (LF, CR or CRLF), in constant time however long the line.
    const e = ctx.lineEnd(p, 'py');
    ctx.yamlWork += e - p + 1;
    let lead = 0;
    while (p + lead < e && (s[p + lead] === ' ' || s[p + lead] === '\t')) lead++;
    if (p + lead < e) {
      if (lead <= keyIndent) break;
      if (start === -1) start = p + lead;
      end = e;
    }
    p = s[e] === '\r' && s[e + 1] === '\n' ? e + 2 : e + 1;
  }
  return start === -1 ? null : { start, end };
}

/** A quote, or the # of a Rust raw string: what can follow a literal's prefix. */
const isLiteralOpen = (c: string | undefined) => c === '"' || c === "'" || c === '#';

/**
 * Whether decoding could still make a secret name in a text: a secret word, a source escape (\x \u \U octal), or a
 * secret word once backslashes (and line continuations) are dropped (identity escapes: pa\ssword; continuations: pass\<LF>word, also JSON-escaped).
 */
const mayHoldName = (t: string) =>
  anyNameWord(t) || (t.includes('\\') && (SOURCE_ESCAPE.test(t) || anyNameWord(t.replace(/\\+(?:\r\n|[\n\r\u2028\u2029nr])?/g, ''))));

/**
 * The spans of the original text holding the value of a quoted secret setting, in any quoting style and at any depth of
 * JSON encoding (overlapping, unsorted: callers merge them).
 */
export function secretAssignmentSpans(text: string): Span[] {
  // The same text is read several times by one redaction (each rendering level, detection then replacement): the last
  // few answers are kept.
  const hit = memo.find((m) => m.text === text);
  if (hit) return hit.spans.map((s) => ({ ...s }));
  const out: Span[] = [];
  // Decoding only removes escapes; it can spell a secret word only through an escape (mayHoldName). A text with neither
  // a secret word nor such an escape holds none.
  if (mayHoldName(text)) {
    let layer: Layer | null = { text, from: null, to: null };
    for (let depth = 0; layer && depth <= MAX_LAYERS; depth++) {
      // Also read with typographic quotes as ASCII ones: PowerShell takes “…” ‘…’ (and „ ‚ ‛) as string quotes. One code
      // unit each, so the positions are the same.
      const views = SMART_QUOTE.test(layer.text) ? [layer.text, asciiQuotes(layer.text)] : [layer.text];
      for (const view of views) {
        for (const r of layerSpans(view)) {
          const sp = layer.from ? { start: layer.from[r.start]!, end: layer.to![r.end - 1]! } : r;
          out.push({ start: Math.max(0, sp.start), end: Math.min(text.length, sp.end) });
        }
      }
      // No secret word left and no escape to make one: deeper layers hold none either.
      if (!mayHoldName(layer.text)) break;
      layer = decodeLayer(layer);
    }
  }
  memo.unshift({ text, spans: out });
  if (memo.length > MEMO_SIZE) memo.pop();
  return out.map((s) => ({ ...s }));
}

/** Typographic quotes PowerShell reads as string quotes: double \u201C \u201D \u201E, single \u2018 \u2019 \u201A \u201B. */
const SMART_QUOTE = /[\u201C\u201D\u201E\u2018\u2019\u201A\u201B]/;
const asciiQuotes = (t: string) => t.replace(/[\u201C\u201D\u201E]/g, '"').replace(/[\u2018\u2019\u201A\u201B]/g, "'");

const MEMO_SIZE = 6;
const memo: { text: string; spans: Span[] }[] = [];
const NAME_TEST = new RegExp(NAME_WORD.source, 'i');
const anyNameWord = (s: string) => NAME_TEST.test(s);

/** Sorted, merged spans. */
export function mergeSpans(spans: Span[]): Span[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  const out: Span[] = [];
  for (const s of sorted) {
    const last = out.at(-1);
    if (last && s.start <= last.end) last.end = Math.max(last.end, s.end);
    else out.push({ ...s });
  }
  return out;
}
