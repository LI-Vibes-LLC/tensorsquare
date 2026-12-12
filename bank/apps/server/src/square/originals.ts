import { squareModeOn } from './mode.js';

// TensorSquare's fork (docs/fork-ledger.md). A package's originals inside a Square (QC80-1): each is read whole, checked
// for credentials and, if JSON or a table, parsed to be redacted value by value, which allocates an object (a number
// too: QC81-1, the redactor keeps numbers exactly as written) or a cell per value. Inside a Square the Bank has 400 MB,
// so an original is held to a size and a number of values that fit beside the rest; a larger one is left out (its
// record kept), as one that can't be checked is.

export const SQUARE_ORIGINAL_LIMITS = {
  /** One original's bytes (the Square's own limit on a file: gate.ts SQUARE_FILE_LIMITS). */
  bytes: 16 * 1024 * 1024,
  /** Values in one original: JSON's (objects, arrays, and every member and element), or a table's cells. */
  units: 1_000_000,
};

const OPEN_OBJECT = 0x7b; // {
const OPEN_ARRAY = 0x5b; // [
const COMMA = 0x2c;
const TAB = 0x09;
const NEWLINE = 0x0a;

/**
 * Whether a Square leaves this original out before parsing it: too large, or more values than fit. Counted on the
 * bytes: in JSON every value after the first in an object or array follows a comma, each container opens with a bracket
 * and each JSON Lines record starts a line, so commas, brackets and newlines bound the values (one inside a string
 * counts too: it can only leave out more, never let in more). Plain TensorBank: never.
 */
export function squareOriginalRefused(bytes: Buffer, mime: string): boolean {
  if (!squareModeOn()) return false;
  if (bytes.length > SQUARE_ORIGINAL_LIMITS.bytes) return true;
  const json = /json/i.test(mime);
  const sep = /^text\/csv/i.test(mime) ? COMMA : /^text\/tab-separated-values/i.test(mime) ? TAB : null;
  if (!json && sep === null) return false;
  let units = 1;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (json ? b === OPEN_OBJECT || b === OPEN_ARRAY || b === COMMA || b === NEWLINE : b === sep || b === NEWLINE) {
      if (++units > SQUARE_ORIGINAL_LIMITS.units) return true;
    }
  }
  return false;
}
