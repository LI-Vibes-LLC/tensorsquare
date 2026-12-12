// Filters written into a search (`tag:x`, `project:"Big Project"`, type, source, kind), read the same way by apps'
// search (memory.ts parseAppQuery) and the Library's search box (web Library.tsx, which imports this file). No imports:
// the web app bundles it as it is.

export const FILTER_KEYS = ['project', 'type', 'tag', 'source', 'kind'] as const;
export type FilterKey = (typeof FILTER_KEYS)[number];

/**
 * Splits filters out of a search. Tokens are read with their quotes (QC406-1, QC407-4): a "phrase" is one token and
 * never a filter, a quote inside a token runs to its closing quote (project:"Big Project"), and a token whose quote
 * isn't closed is left as written. With `all` false (the Library while typing) only finished tokens, followed by a
 * space, are taken. Values are lowercased except a project's; a kind other than source or derived isn't a filter.
 * Returns found null when nothing was taken (rest is then the text unchanged).
 */
export function splitFilters(s: string, all = true): { rest: string; found: Partial<Record<FilterKey, string>> | null } {
  const found: Partial<Record<FilterKey, string>> = {};
  const keep: string[] = [];
  let i = 0;
  let taken = false;
  while (i < s.length) {
    const start = i;
    while (i < s.length && /\s/.test(s[i]!)) i++;
    const space = s.slice(start, i);
    if (i >= s.length) {
      keep.push(space);
      break;
    }
    const from = i;
    let closed = true;
    while (i < s.length && !/\s/.test(s[i]!)) {
      if (s[i] === '"') {
        const end = s.indexOf('"', i + 1);
        if (end < 0) {
          closed = false;
          i = s.length;
          break;
        }
        i = end + 1;
      } else i++;
    }
    const token = s.slice(from, i);
    const finished = closed && (all || i < s.length);
    const m = finished && token[0] !== '"' ? /^(project|type|tag|source|kind):(?:"([^"]*)"|([^"\s]+))$/i.exec(token) : null;
    const k = m?.[1]!.toLowerCase() as FilterKey | undefined;
    let v = (m?.[2] ?? m?.[3] ?? '').trim();
    if (k && k !== 'project') v = v.toLowerCase();
    if (m && k && v && (k !== 'kind' || v === 'source' || v === 'derived')) {
      found[k] = v;
      taken = true;
      keep.push(space ? ' ' : '');
    } else keep.push(space, token);
  }
  return taken ? { rest: keep.join('').replace(/\s+/g, ' ').trimStart(), found } : { rest: s, found: null };
}
