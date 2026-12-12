// Browser storage, best effort (TensorBank's QC417-5, QC420-4): what is kept in this browser (the theme, folded
// sections, the phone's tab bar, last-seen counts, recent places, each module's last route) is a convenience, never
// something the app needs. Storage that is blocked, full or missing never throws out of here, and a stored value is only
// used once it passes its check (edited, garbled or from an older build, it is as if nothing were stored).

type Area = 'local' | 'session';

function area(which: Area): Storage | null {
  try {
    return which === 'local' ? window.localStorage : window.sessionStorage;
  } catch {
    return null;
  }
}

/** The text stored under `key`, or null (nothing stored, or storage unavailable). */
export function readText(key: string, which: Area = 'local'): string | null {
  try {
    return area(which)?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

/** The JSON stored under `key` when `valid` accepts it, else null. */
export function readStored<T>(key: string, valid: (v: unknown) => v is T, which: Area = 'local'): T | null {
  const raw = readText(key, which);
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    return valid(v) ? v : null;
  } catch {
    return null;
  }
}

/** Keeps `value` (text as is, anything else as JSON; null removes it). False when this browser couldn't keep it: the
 * caller says so where the owner made a choice. */
export function writeStored(key: string, value: unknown, which: Area = 'local'): boolean {
  try {
    const s = area(which);
    if (!s) return false;
    if (value === null || value === undefined) s.removeItem(key);
    else s.setItem(key, typeof value === 'string' ? value : JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

/** A list of strings, each passing `each` (when given). */
export function isStringList(v: unknown, each?: (s: string) => boolean): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string' && (!each || each(x)));
}

/** An object of finite numbers (counts, times). */
export function isNumberRecord(v: unknown): v is Record<string, number> {
  return !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((x) => typeof x === 'number' && Number.isFinite(x));
}
