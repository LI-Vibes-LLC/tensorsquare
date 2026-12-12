/**
 * A Hall history page's cursor (QC-ab4-20): the last row shown, by its time and id ("ms:id"), the lists' own order, so
 * rows made in the same millisecond on either side of a page's end are each reached. A time alone (a cursor from before)
 * goes on from that time, as it did. Anything else is the first page.
 */
export interface PageCursor {
  ms: number;
  id: string;
}

export function pageCursor(before: unknown): PageCursor {
  const s = typeof before === 'number' ? String(before) : typeof before === 'string' ? before : '';
  const m = /^(\d{1,16})(?::([a-z0-9_]{1,40}))?$/.exec(s);
  return m ? { ms: Number(m[1]), id: m[2] ?? '' } : { ms: Number.MAX_SAFE_INTEGER, id: '' };
}

export const cursorOf = (ms: number, id: string): string => `${ms}:${id}`;
