import { BUCKETS_MS, bucketOf } from '../ingest.js';

// Medians and 95th percentiles read from the fixed-bucket histograms (hall_edge_days). A histogram keeps
// counts per bucket, not the durations, so a percentile is placed inside its bucket by linear interpolation: always an
// estimate, which every screen says ("about", H-15). The last bucket (3 days or more) has no upper edge: a percentile
// that falls in it is "over 3 days" (`over`).

/** Counts by bucket index (0 .. BUCKETS_MS.length). */
export type Hist = Map<number, number>;

export interface Stat {
  /** How many durations it is read from. */
  n: number;
  median_ms: number;
  p95_ms: number;
  /** The median (or the 95th) fell in the open last bucket: "over 3 days". */
  median_over: boolean;
  p95_over: boolean;
}

export const newHist = (): Hist => new Map();

export function addTo(h: Hist, bucket: number, n: number): void {
  if (n > 0) h.set(bucket, (h.get(bucket) ?? 0) + n);
}

export function addDuration(h: Hist, ms: number): void {
  addTo(h, bucketOf(ms), 1);
}

export function merge(into: Hist, from: Hist): void {
  for (const [b, n] of from) addTo(into, b, n);
}

const lower = (b: number) => (b === 0 ? 0 : BUCKETS_MS[b - 1]!);
const upper = (b: number) => (b < BUCKETS_MS.length ? BUCKETS_MS[b]! : null);

/** The q-quantile (0 < q < 1), interpolated inside its bucket; over: it fell in the open last bucket. */
export function quantile(h: Hist, q: number): { ms: number; over: boolean } | null {
  let total = 0;
  for (const n of h.values()) total += n;
  if (!total) return null;
  const rank = q * total;
  let seen = 0;
  for (const b of [...h.keys()].sort((x, y) => x - y)) {
    const n = h.get(b)!;
    if (seen + n >= rank) {
      const lo = lower(b);
      const hi = upper(b);
      if (hi === null) return { ms: lo, over: true };
      const within = n ? (rank - seen) / n : 0;
      return { ms: Math.round(lo + (hi - lo) * Math.min(1, Math.max(0, within))), over: false };
    }
    seen += n;
  }
  const last = Math.max(...h.keys());
  return { ms: lower(last), over: upper(last) === null };
}

export function stat(h: Hist): Stat | null {
  let n = 0;
  for (const c of h.values()) n += c;
  const m = quantile(h, 0.5);
  const p = quantile(h, 0.95);
  if (!n || !m || !p) return null;
  return { n, median_ms: m.ms, p95_ms: p.ms, median_over: m.over, p95_over: p.over };
}
