const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
const dtf = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const df = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

export function parseTime(s: string | number | null | undefined): Date | null {
  if (s === null || s === undefined || s === '') return null;
  const d = typeof s === 'number' ? new Date(s * 1000) : new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function relTime(s: string | number | null | undefined): string {
  const d = parseTime(s);
  if (!d) return '—';
  const sec = Math.round((d.getTime() - Date.now()) / 1000);
  const abs = Math.abs(sec);
  if (abs < 45) return 'just now';
  if (abs < 3600) return rtf.format(Math.round(sec / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(sec / 3600), 'hour');
  if (abs < 86400 * 30) return rtf.format(Math.round(sec / 86400), 'day');
  return df.format(d);
}

export function absTime(s: string | number | null | undefined): string {
  const d = parseTime(s);
  return d ? dtf.format(d) : '—';
}

export function shortDate(s: string | null | undefined): string {
  const d = parseTime(s);
  return d ? df.format(d) : '—';
}

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

export function plural(n: number, word: string, pluralWord = `${word}s`): string {
  return `${n.toLocaleString()} ${n === 1 ? word : pluralWord}`;
}

export function shortId(id: string): string {
  const [prefix, rest] = id.split('_');
  return rest ? `${prefix}_…${rest.slice(-6)}` : id;
}

/** Review is about AI-written claims (summaries, saved memories); on other records only a dispute or rejection matters. */
export function showsReview(r: { origin_kind: string; review_state: string }): boolean {
  return r.origin_kind === 'ai' || r.origin_kind === 'agent' || r.review_state === 'disputed' || r.review_state === 'rejected';
}

export function titleCase(s: string): string {
  return s.replace(/[_-]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
}

/** Splits text carrying \u0002…\u0003 highlight markers into plain and highlighted runs. */
export function highlightRuns(s: string): { text: string; hl: boolean }[] {
  const out: { text: string; hl: boolean }[] = [];
  let hl = false;
  let buf = '';
  for (const ch of s) {
    if (ch === '\u0002' || ch === '\u0003') {
      if (buf) out.push({ text: buf, hl });
      buf = '';
      hl = ch === '\u0002';
    } else buf += ch;
  }
  if (buf) out.push({ text: buf, hl });
  return out;
}
