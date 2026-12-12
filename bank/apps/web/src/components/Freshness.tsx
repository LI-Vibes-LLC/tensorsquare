import { useApi } from '../hooks';

// Freshness (server freshness.ts): how current a record's information is, 0..1, computed when asked. Its class
// is the owner's choice for the record, else its source's, else a default by kind of record.

export type DecayClass = 'transient' | 'ordinary' | 'durable';

/** Fields the Library search adds to each hit (not yet in types.ts, which other screens share). */
export interface FreshFields {
  freshness?: number;
  freshness_class?: DecayClass;
  freshness_uncertain?: boolean;
  expired?: boolean;
  decay_class?: DecayClass | null;
  valid_until?: string | null;
}

export interface FreshnessInfo {
  value: number;
  class: DecayClass;
  uncertain: boolean;
  expired: boolean;
}

export const CLASS_LABEL: Record<DecayClass, string> = { transient: 'Fades fast', ordinary: 'Ordinary', durable: "Doesn't fade" };

/** Choices for a record's class; null means "whatever its source or kind says". */
export const CLASS_CHOICES: { value: DecayClass | null; label: string }[] = [
  { value: null, label: 'Default (by source)' },
  { value: 'transient', label: 'Fades fast' },
  { value: 'ordinary', label: 'Ordinary' },
  { value: 'durable', label: "Doesn't fade" },
];

export interface HalfLives {
  transient: number;
  ordinary: number;
}
const DEFAULT_HALF_LIVES: HalfLives = { transient: 14, ordinary: 90 };

// Fetched once per page load: they only word tooltips, and change rarely (Settings).
let cachedHalfLives: HalfLives | null = null;

/** The owner's half-lives (Settings), falling back to the defaults while loading or if unavailable. */
export function useHalfLives(): HalfLives {
  const q = useApi<{ freshness?: Partial<HalfLives> }>(cachedHalfLives ? null : '/settings');
  const f = q.data?.freshness;
  if (f && !cachedHalfLives) cachedHalfLives = { transient: f.transient ?? DEFAULT_HALF_LIVES.transient, ordinary: f.ordinary ?? DEFAULT_HALF_LIVES.ordinary };
  return cachedHalfLives ?? DEFAULT_HALF_LIVES;
}

/** A YYYY-MM-DD date as the owner's calendar shows it (not shifted by the time zone, as Date parsing would). */
export function dateOnly(v: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).toLocaleDateString(undefined, { dateStyle: 'medium' }) : v;
}

export function classPhrase(c: DecayClass, hl: HalfLives): string {
  if (c === 'durable') return "doesn't fade";
  return `halves every ${hl[c]} days`;
}

/** One line for a tooltip: "Freshness 82% · ordinary (halves every 90 days)". */
export function freshnessTip(f: FreshnessInfo, hl: HalfLives, validUntil?: string | null): string {
  if (f.expired) return `Expired${validUntil ? ` on ${dateOnly(validUntil)}` : ''}: no longer current, though still found`;
  if (f.uncertain) return `Date unknown, so freshness can't be told · ${f.class} (${classPhrase(f.class, hl)})`;
  return `Freshness ${Math.round(f.value * 100)}% · ${f.class} (${classPhrase(f.class, hl)})`;
}

export function freshnessTone(f: FreshnessInfo): 'high' | 'mid' | 'low' | 'unknown' | 'expired' {
  if (f.expired) return 'expired';
  if (f.uncertain) return 'unknown';
  return f.value >= 0.6 ? 'high' : f.value >= 0.25 ? 'mid' : 'low';
}

/** A tiny meter: a short track filled to the freshness, dashed when the date is unknown. */
export function FreshnessMeter({ f, title, wide }: { f: FreshnessInfo; title?: string; wide?: boolean }) {
  const tone = freshnessTone(f);
  const pct = tone === 'unknown' ? 0 : Math.max(6, Math.round(f.value * 100));
  return (
    <span className={`fresh fresh-${tone}${wide ? ' wide' : ''}`} title={title} role="img" aria-label={title ?? `Freshness ${Math.round(f.value * 100)}%`}>
      <span className="fresh-fill" style={{ width: `${pct}%` }} />
    </span>
  );
}

/** The search hit's freshness fields as one object, or null when the server didn't send them. */
export function hitFreshness(h: FreshFields): FreshnessInfo | null {
  if (typeof h.freshness !== 'number' || !h.freshness_class) return null;
  return { value: h.freshness, class: h.freshness_class, uncertain: !!h.freshness_uncertain, expired: !!h.expired };
}
