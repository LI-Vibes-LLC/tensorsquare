import { decodeEntities } from './html-entities.js';
import { ID_PATTERN } from './util.js';
import { memoized } from './textmemo.js';

// What a text names that bounds who may read its record: record ids and calls to TensorBank tools whose answers no
// citation bounds. Pure functions (no database), so migrations read stored text exactly as records.ts reads new text.

/**
 * TensorBank tools whose results carry details no [rec_...] citation bounds (see records.ts ingestSourceItem): watched
 * questions, people, project lists, connection status, a bot's index (its catalog's project and tag names) and work (its
 * params: watched questions, catalogs, commitments) and commitments (an item the owner made private, its text as they
 * keep it). The PC collector looks for the same names in the raw session.
 */
// Voice profiles too: a guide, drafts and posts, cited by voice item, not record.
export const UNCITED_TOOLS = /tensorbank_(watches|people|list_projects|connection_status|index|next_work|commitments|voice(?:_drafts|_posted)?|handoffs?|ask_librarian|librarian_briefs)\b/;

/** Every record id a text names, bracketed as a citation or bare (as tools return it). */
// A record id standing alone, or right after a JSON escape (an id after an escaped newline in a stored
// original or a pasted tool input follows the escape's letter: \nrec_…).
const RECORD_ID_ANY = new RegExp(`(?:(?<![A-Za-z0-9_])|(?<=\\\\[nrtbf])|(?<=\\\\u[0-9a-fA-F]{4}))(rec_${ID_PATTERN})(?![A-Za-z0-9_])`, 'g');

// (A large text's answers are kept by its hash: textmemo.ts.)
export function recordIdsIn(text: string): string[] {
  return memoized('recordIdsIn', text, () => {
    const ids = new Set<string>();
    eachSpelling(text, (t) => {
      for (const m of t.matchAll(RECORD_ID_ANY)) ids.add(m[1]!);
    });
    return [...ids];
  });
}

/** Whether a text (in any of its spellings) calls a tool in UNCITED_TOOLS. */
export function callsUncitedTool(text: string): boolean {
  return memoized('callsUncitedTool', text, () => {
    let found = false;
    eachSpelling(text, (t) => {
      found ||= UNCITED_TOOLS.test(t);
    });
    return found;
  });
}

/** The UNCITED_TOOLS names a text calls, in any of its spellings. */
export function uncitedToolsIn(text: string): string[] {
  return memoized('uncitedToolsIn', text, () => {
    const tools = new Set<string>();
    const re = new RegExp(UNCITED_TOOLS.source, 'g');
    eachSpelling(text, (t) => {
      for (const m of t.matchAll(re)) tools.add(m[0]);
    });
    return [...tools];
  });
}

/** JSON string escapes nested at most this deep are decoded when a text is read for what it names. */
const ESCAPE_DEPTH = 4;

/**
 * Calls `fn` with a text and then with it with its JSON string escapes decoded, a level at a time (JSON inside a
 * JSON string), until nothing changes: an id or tool name spelled with escapes (a backslash-u escape for its first
 * letter, say) in a conversation export or a tool's JSON is read as what it decodes to. Only one decoded copy is held
 * at a time.
 */
export function eachSpelling(text: string, fn: (t: string) => void, depth = 0): void {
  // Every spelling also without NUL characters, whether the text held them (records.ts withoutNul stores it so) or an
  // escape decoded to one (\u0000 in a tool's JSON): either may split an id, a tool name, an entity or an escape that
  // reads whole without them, so the NUL-less spelling is read in all its own spellings too (at any decoding level,
  // a bounded number of times).
  const read = (t: string) => {
    fn(t);
    if (t.includes('\u0000') && depth < ESCAPE_DEPTH) eachSpelling(t.replace(/\u0000/g, ''), fn, depth + 1);
  };
  const both = (t: string) => {
    read(t);
    // As Markdown shows it too: rec\_… and tensorbank&#95;people are rec_… and tensorbank_people on the page.
    const shown = markupDecoded(t);
    if (shown !== t) read(shown);
  };
  both(text);
  let cur = text;
  for (let depth = 0; depth < ESCAPE_DEPTH && cur.includes('\\'); depth++) {
    const next = cur.replace(/\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))/g, (_m, hex: string | undefined, ch: string | undefined) =>
      hex ? String.fromCharCode(parseInt(hex, 16)) : ch === 'n' ? '\n' : ch === 'r' ? '\r' : ch === 't' ? '\t' : ch === 'b' || ch === 'f' ? ' ' : ch!,
    );
    if (next === cur) break;
    both(next);
    cur = next;
  }
}

/**
 * A text as Markdown renders it: HTML character references (&#95;, &#x5f;, &lowbar;, &fjlig;… every named one) decoded and backslash
 * escapes of ASCII punctuation (\_ \* \[) taken as the character, repeated (&amp;#95; is &#95; is _) at most
 * ESCAPE_DEPTH times. Linear per pass.
 */
export function markupDecoded(text: string): string {
  let cur = text;
  for (let i = 0; i < ESCAPE_DEPTH && (cur.includes('&') || cur.includes('\\')); i++) {
    const next = decodeEntities(cur)
      .replace(/\\([!-/:-@[-`{-~])/g, '$1');
    if (next === cur) break;
    cur = next;
  }
  return cur;
}
