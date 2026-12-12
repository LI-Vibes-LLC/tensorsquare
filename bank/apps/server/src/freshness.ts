import type { DB } from './db/db.js';
import { getSetting, SETTING_KEYS } from './settings.js';

// Freshness: how current a record's information is, computed at query time, never stored.
//   freshness = 2 ^ (-age / half-life),   age = query time - the information's own time
// The information's time is when the source last changed it (or when it was made), or a later explicit
// verification; importing, indexing or reading it never makes it younger. A record with no such time gets a
// fixed, visibly uncertain value. Search ranks within relevant results by it, boundedly (rankFactor): an old,
// exactly matching record still outranks a fresh, barely related one.
//
// Classes: transient (operational, fades fast), ordinary (project context), durable (confirmed knowledge: no
// decay). A record's class is the owner's choice for it, else its source's (Sources), else a default.

export const DECAY_CLASSES = ['transient', 'ordinary', 'durable'] as const;
export type DecayClass = (typeof DECAY_CLASSES)[number];

export const DEFAULT_HALF_LIVES = { transient: 14, ordinary: 90 };
export const HALF_LIFE_LIMITS = { min: 1, max: 3650 };

/** A record with no time of its own: neither fresh nor stale, and shown as uncertain. */
export const UNCERTAIN_FRESHNESS = 0.6;
/** Past its valid-until date: no longer current, though still found. */
const EXPIRED_FRESHNESS = 0.15;
/** At most this much of a result's score depends on freshness (bounded adjustment). */
const FRESHNESS_WEIGHT = 0.3;

export interface HalfLives {
  transient: number;
  ordinary: number;
}

export function halfLives(db: DB): HalfLives {
  const read = (key: string, d: number) => {
    const v = Number(getSetting(db, key));
    return Number.isFinite(v) && v >= HALF_LIFE_LIMITS.min && v <= HALF_LIFE_LIMITS.max ? v : d;
  };
  return { transient: read(SETTING_KEYS.halfLifeTransient, DEFAULT_HALF_LIVES.transient), ordinary: read(SETTING_KEYS.halfLifeOrdinary, DEFAULT_HALF_LIVES.ordinary) };
}

/** Sources whose items are operational by nature (a thread, an event). */
const TRANSIENT_SOURCES = new Set(['gmail', 'gcal']);
/** Types that state durable knowledge when confirmed. */
const DURABLE_TYPES = new Set(['decision', 'preference', 'fact', 'memory', 'profile', 'policy']);

export interface FreshnessInput {
  decay_class: string | null;
  rule_class: string | null;
  source: string;
  review_state: string;
  origin_kind: string;
  type: string;
  source_created_at: string | null;
  source_modified_at: string | null;
  verified_at: string | null;
  valid_until: string | null;
}

export function effectiveClass(r: Pick<FreshnessInput, 'decay_class' | 'rule_class' | 'source' | 'review_state' | 'origin_kind' | 'type'>): DecayClass {
  for (const c of [r.decay_class, r.rule_class]) if (c && (DECAY_CLASSES as readonly string[]).includes(c)) return c as DecayClass;
  if (TRANSIENT_SOURCES.has(r.source)) return 'transient';
  if (r.review_state === 'confirmed' && (r.origin_kind === 'owner' || DURABLE_TYPES.has(r.type))) return 'durable';
  return 'ordinary';
}

const ms = (s: string | null) => {
  if (!s) return NaN;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : NaN;
};

/** The information's own time: its last change at the source (or creation), or a later verification. */
export function referenceTime(r: Pick<FreshnessInput, 'source_created_at' | 'source_modified_at' | 'verified_at'>): number {
  const own = Number.isFinite(ms(r.source_modified_at)) ? ms(r.source_modified_at) : ms(r.source_created_at);
  const verified = ms(r.verified_at);
  if (Number.isFinite(verified) && (!Number.isFinite(own) || verified > own)) return verified;
  return own;
}

export interface Freshness {
  value: number;
  class: DecayClass;
  uncertain: boolean;
  expired: boolean;
}

export function freshness(r: FreshnessInput, nowMs: number, hl: HalfLives): Freshness {
  const cls = effectiveClass(r);
  // A date (YYYY-MM-DD, as the record panel sets it) is valid through that whole day (UTC); expired after it.
  const until = r.valid_until && /^\d{4}-\d{2}-\d{2}$/.test(r.valid_until) ? Date.parse(`${r.valid_until}T23:59:59.999Z`) : ms(r.valid_until);
  const expired = Number.isFinite(until) && until < nowMs;
  if (expired) return { value: EXPIRED_FRESHNESS, class: cls, uncertain: false, expired };
  if (cls === 'durable') return { value: 1, class: cls, uncertain: false, expired };
  const ref = referenceTime(r);
  if (!Number.isFinite(ref)) return { value: UNCERTAIN_FRESHNESS, class: cls, uncertain: true, expired };
  const ageDays = Math.max(0, nowMs - ref) / 86_400_000;
  return { value: 2 ** (-ageDays / hl[cls]), class: cls, uncertain: false, expired };
}

/** How much of a result's relevance score it keeps for its freshness: 1 when fresh, never below 0.7. */
export function rankFactor(f: number): number {
  return 1 - FRESHNESS_WEIGHT * (1 - Math.max(0, Math.min(1, f)));
}

/** SQL columns (on records `r`) that freshness reads, with the source's default class. */
export const FRESHNESS_COLUMNS = `r.decay_class, (SELECT sr.decay_class FROM source_rules sr WHERE sr.source = r.source) AS rule_class, r.source, r.review_state,
  r.origin_kind, r.type, r.source_created_at, r.source_modified_at, r.verified_at, r.valid_until`;
