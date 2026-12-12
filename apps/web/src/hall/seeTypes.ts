// TensorHall H1 (See): what the server's map routes answer (apps/square-server/src/hall/see/map.ts), and the words for
// its numbers. Durations come from histograms: estimates, so they are said with "about" (H-15).

export type HallWindow = '24h' | '7d' | '30d' | '90d';
export type Lens = 'speed' | 'wait' | 'failures' | 'cost';

export interface Stat {
  n: number;
  median_ms: number;
  p95_ms: number;
  median_over: boolean;
  p95_over: boolean;
}

export interface Range {
  window: HallWindow;
  from_ms: number;
  to_ms: number;
  days: string[];
}

export interface MapNode {
  id: string;
  kind: 'owner' | 'person' | 'agent' | 'outside' | 'group' | 'bank' | 'helper';
  name: string;
  role: string | null;
  vendor: string | null;
  status: string | null;
  members: number;
  schedules: number;
  stops: number;
}

export interface MapEdge {
  id: string;
  from: string;
  to: string;
  hops: number;
  kinds: Record<string, number>;
  answered: number;
  failed: number;
  waiting: number;
  held: number;
  approx: number;
  failure_share: number;
  speed: Stat | null;
  wait: Stat | null;
  pickup: Stat | null;
  round_trip: Stat | null;
  cost: null;
}

export interface MapLoop {
  a: string;
  b: string;
  times: number;
  rounds_avg: number;
  rounds_max: number;
  stopped: number;
  approx: number;
}

export interface Thresholds {
  speed: { ok: number; warn: number };
  wait: { ok: number; warn: number };
  failures: { ok: number; warn: number };
}

export interface HallMapData {
  range: Range;
  owner: string;
  grouped: boolean;
  nodes: MapNode[];
  edges: MapEdge[];
  loops: MapLoop[];
  memory: { agent: string; reads: number; saves: number }[];
  helpers: { helper: string; agent: string; runs: number }[];
  layout: Record<string, { x: number; y: number }>;
  thresholds: Thresholds;
  since: string | null;
  /** Day-counted figures (TensorBank reads and saves, helper, wake and schedule runs) start at this UTC day. */
  counters_from: string;
  building: boolean;
}

export interface OwnerTime {
  items: number;
  wait_median_ms: number | null;
  wait_total_ms: number;
  attention: { measured: number; total_ms: number; median_ms: number | null; unseen: number };
}

export interface EdgeSheetData {
  range: Range;
  edge: MapEdge | null;
  per_day: { day: string; hops: number }[];
  threads: { thread_id: string; hops: number; last_ms: number; approx: number }[];
  loop: MapLoop | null;
  owner: OwnerTime;
}

export interface AgentSheetData {
  range: Range;
  agent: { id: string; kind: string; name: string; role: string | null; vendor: string | null; status: string; reachability: string[]; last_seen_at: string | null; status_state: string | null; status_set_at: string | null };
  in: { from: string; hops: number }[];
  out: { to: string; hops: number }[];
  pickup: Stat | null;
  answer: Stat | null;
  failed: number;
  received: number;
  wake: { live: boolean; attempts: number; failures: number };
  schedules: { id: string; name: string; enabled: boolean }[];
  schedule_runs: number;
  helper: { runs: number; minutes: number };
  memory: { reads: number; saves: number };
  stops: number;
  loops: MapLoop[];
  names: Record<string, string>;
  counters_from: string;
}

export interface Replay {
  range: Range;
  edges: { id: string; from: string; to: string }[];
  counts: number[][];
}

export interface HallGlance {
  answer: Stat | null;
  waited: OwnerTime & { by: Record<'held_message' | 'effect' | 'change_card', number> };
  wait_share: number | null;
  loops: { count: number; top: MapLoop | null };
  slowest: { from: string; to: string; speed: Stat } | null;
  busiest: { from: string; to: string; hops: number } | null;
  names: Record<string, string>;
}

export const WINDOW_WORDS: Record<HallWindow, string> = { '24h': 'the last 24 hours', '7d': 'the last 7 days', '30d': 'the last 30 days', '90d': 'the last 90 days' };
export const WINDOW_LABEL: Record<HallWindow, string> = { '24h': '24 hours', '7d': '7 days', '30d': '30 days', '90d': '90 days' };
export const LENS_LABEL: Record<Lens, string> = { speed: 'Speed', wait: 'Waiting on you', failures: 'Failures', cost: 'Cost' };

const n = (v: number) => v.toLocaleString();
export const count = (v: number, one: string, many = `${one}s`) => `${n(v)} ${v === 1 ? one : many}`;

/** "45 s", "6 min", "2 h 10 min", "3 days". */
export function dur(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 && h < 10 ? `${h} h ${m % 60} min` : `${Math.round(m / 60)} h`;
  const d = Math.round((h / 24) * 10) / 10;
  return `${d} ${d === 1 ? 'day' : 'days'}`;
}

/** A histogram's median, said as an estimate. */
export const about = (s: Stat | null, which: 'median' | 'p95' = 'median'): string =>
  !s ? 'none yet' : (which === 'median' ? s.median_over : s.p95_over) ? 'over 3 days' : `about ${dur(which === 'median' ? s.median_ms : s.p95_ms)}`;

export const pct = (x: number) => (x === 0 ? '0%' : x < 0.01 ? 'under 1%' : `${Math.round(x * 100)}%`);

export type Tone = 'ok' | 'warn' | 'err' | 'none';

/** The tone a lens gives an edge, by the thresholds in its legend; 'none' where it has no number. */
export function toneOf(e: MapEdge, lens: Lens, t: Thresholds): Tone {
  if (lens === 'cost') return 'none';
  if (lens === 'failures') return !e.hops ? 'none' : e.failure_share < t.failures.ok ? 'ok' : e.failure_share < t.failures.warn ? 'warn' : 'err';
  const s = lens === 'speed' ? e.speed : e.wait;
  if (!s) return 'none';
  const v = s.median_over ? Infinity : s.median_ms;
  const th = lens === 'speed' ? t.speed : t.wait;
  return v < th.ok ? 'ok' : v < th.warn ? 'warn' : 'err';
}

/** An edge's number under a lens, as its label says it. */
export function lensText(e: MapEdge, lens: Lens): string {
  if (lens === 'cost') return 'not measurable';
  if (lens === 'failures') return pct(e.failure_share);
  const s = lens === 'speed' ? e.speed : e.wait;
  if (!s) return lens === 'speed' ? 'no answers' : 'nothing held';
  return about(s);
}

export function legendWords(lens: Lens, t: Thresholds): { tone: Tone; words: string }[] {
  if (lens === 'speed')
    return [
      { tone: 'ok', words: `Quick: answered in under ${dur(t.speed.ok)} (median)` },
      { tone: 'warn', words: `Slow: ${dur(t.speed.ok)} to ${dur(t.speed.warn)}` },
      { tone: 'err', words: `Very slow: over ${dur(t.speed.warn)}` },
      { tone: 'none', words: 'No answers yet (posts, or nothing answered)' },
    ];
  if (lens === 'wait')
    return [
      { tone: 'ok', words: `Short wait: under ${dur(t.wait.ok)} before you acted (median)` },
      { tone: 'warn', words: `Long wait: ${dur(t.wait.ok)} to ${dur(t.wait.warn)}` },
      { tone: 'err', words: `Very long wait: over ${dur(t.wait.warn)}` },
      { tone: 'none', words: 'Nothing on it waited for you' },
    ];
  if (lens === 'failures')
    return [
      { tone: 'ok', words: `Few: under ${pct(t.failures.ok)} failed, were rejected, expired or were declined` },
      { tone: 'warn', words: `Some: ${pct(t.failures.ok)} to ${pct(t.failures.warn)}` },
      { tone: 'err', words: `Many: over ${pct(t.failures.warn)}` },
    ];
  return [{ tone: 'none', words: 'Not measurable: these messages run on your agents’ own subscriptions, and nothing reports their cost yet' }];
}

export const kindWords: Record<string, [string, string]> = {
  ask: ['question', 'questions'],
  input: ['follow-up', 'follow-ups'],
  post: ['message', 'messages'],
  handoff: ['hand-off', 'hand-offs'],
  work: ['work item', 'work items'],
  schedule: ['scheduled message', 'scheduled messages'],
};

export function kindsSentence(kinds: Record<string, number>): string {
  const parts = Object.entries(kinds)
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => {
      const w = kindWords[k] ?? [k, `${k}s`];
      return `${n(v)} ${v === 1 ? w[0] : w[1]}`;
    });
  return parts.length <= 1 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/** A time the Hall keeps in milliseconds, as the shared Time component takes it (an ISO string; a number is seconds there). */
export const iso = (ms: number): string => new Date(ms).toISOString();

/** What a day-counted figure covers (QC-h1-7): for 24 hours, yesterday and today (UTC), said so; otherwise the window. */
export function byDayWords(window: HallWindow, from: string): string {
  if (window !== '24h') return '';
  const d = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(new Date(`${from}T00:00:00Z`));
  return ` (counted by day: since the start of ${d}, UTC)`;
}
