import { SquareError } from '@tensorsquare/contracts';
import { getSetting, setSetting, type DB } from '../../db.js';
import type { Principal } from '../../principals.js';
import type { Square } from '../../square.js';

// Every detector's starting threshold, in one place (shown to the owner in each finding, adjustable in the
// Hall's Settings, the builder may tune the starting numbers). The owner's own values are kept in the setting
// `hall_thresholds`, each within its bounds; a change is in history (H-12). Thresholds only decide what the Hall points
// out: none raises an autonomy, a rung, a limit or a budget (H-2).

export interface ThresholdDef {
  /** Its starting value. */
  value: number;
  min: number;
  max: number;
  /** What it is, in the Settings table's words. */
  label: string;
  unit: 'count' | 'minutes' | 'hours' | 'days' | 'percent';
}

export const THRESHOLDS = {
  pingPongTurns: { value: 4, min: 3, max: 50, label: 'Ping-pong: turns back and forth with nothing new', unit: 'count' },
  debateLoops: { value: 3, min: 2, max: 50, label: 'Debate: open-ended exchanges between one pair in a week', unit: 'count' },
  retryFails: { value: 5, min: 2, max: 100, label: 'Retry storm: failed deliveries or wake-ups to one agent', unit: 'count' },
  retryWindowMin: { value: 10, min: 1, max: 120, label: 'Retry storm: within this many minutes', unit: 'minutes' },
  loopStopsDay: { value: 3, min: 1, max: 100, label: 'Retry storm: loop stops for one sender in a day', unit: 'count' },
  runsPerDay: { value: 24, min: 2, max: 96, label: 'Runs too often: runs a day', unit: 'count' },
  idleRuns: { value: 3, min: 2, max: 20, label: 'Idle routine: runs in a row nobody looked at', unit: 'count' },
  idleActedRuns: { value: 5, min: 2, max: 20, label: 'Idle routine: runs in a row read and followed by nothing', unit: 'count' },
  staleDays: { value: 14, min: 3, max: 120, label: 'Stale routine: its agent not seen for this many days', unit: 'days' },
  bottleneckItems: { value: 10, min: 3, max: 500, label: 'You are the bottleneck: items on one line', unit: 'count' },
  bottleneckWaitShare: { value: 50, min: 10, max: 100, label: 'You are the bottleneck: your wait as a share of the round trip', unit: 'percent' },
  bottleneckUnchanged: { value: 95, min: 50, max: 100, label: 'You are the bottleneck: share released unchanged', unit: 'percent' },
  slowPickupMin: { value: 60, min: 5, max: 1440, label: 'Slow pickup: median pickup for an agent that only checks its inbox', unit: 'minutes' },
  slowPickupMinN: { value: 5, min: 1, max: 100, label: 'Slow pickup: at least this many messages to judge by', unit: 'count' },
  fanOutOpen: { value: 3, min: 1, max: 50, label: 'Fan-out ahead of trust: questions open at once', unit: 'count' },
  reworkRounds: { value: 3, min: 2, max: 20, label: 'Rework loop: times one work item was sent back', unit: 'count' },
  graduateRuns: { value: 20, min: 5, max: 50, label: 'Ready to graduate: runs', unit: 'count' },
  graduateSuccess: { value: 95, min: 50, max: 100, label: 'Ready to graduate: share that ran', unit: 'percent' },
  graduateQuietDays: { value: 30, min: 7, max: 365, label: 'Ready to graduate: days without your edit', unit: 'days' },
  unprovenWakeFails: { value: 3, min: 1, max: 100, label: 'Unproven agent: failed wake-ups in a week with none working', unit: 'count' },
  quietDays: { value: 30, min: 7, max: 365, label: 'Quiet: days without traffic', unit: 'days' },
} as const satisfies Record<string, ThresholdDef>;

export type ThresholdKey = keyof typeof THRESHOLDS;
export type Thresholds = Record<ThresholdKey, number>;
const SETTING = 'hall_thresholds';

export const DEFAULT_THRESHOLDS: Thresholds = Object.fromEntries(Object.entries(THRESHOLDS).map(([k, d]) => [k, d.value])) as Thresholds;

/** The thresholds in force: the owner's, where set and still within bounds; the starting ones otherwise. */
export function thresholds(db: DB): Thresholds {
  let mine: Record<string, unknown> = {};
  try {
    mine = JSON.parse(getSetting(db, SETTING) ?? '{}') as Record<string, unknown>;
  } catch {
    mine = {};
  }
  const out = { ...DEFAULT_THRESHOLDS };
  for (const [k, d] of Object.entries(THRESHOLDS) as [ThresholdKey, ThresholdDef][]) {
    const v = mine[k];
    if (typeof v === 'number' && Number.isInteger(v) && v >= d.min && v <= d.max) out[k] = v;
  }
  return out;
}

/** The owner changes some (or puts them all back: `reset`). Each value is a whole number within its bounds. */
export function setThresholds(sq: Square, owner: Principal, change: Partial<Record<string, number>>, reset = false): Thresholds {
  const next: Partial<Thresholds> = {};
  if (!reset) {
    const cur = thresholds(sq.db);
    for (const [k, v] of Object.entries(change)) {
      const d = (THRESHOLDS as Record<string, ThresholdDef>)[k];
      if (!d) throw new SquareError('INVALID_REQUEST', `${k}: not a threshold.`);
      if (typeof v !== 'number' || !Number.isInteger(v) || v < d.min || v > d.max) throw new SquareError('INVALID_REQUEST', `${d.label}: a whole number from ${d.min} to ${d.max}.`);
    }
    for (const k of Object.keys(THRESHOLDS) as ThresholdKey[]) if ((change[k] ?? cur[k]) !== DEFAULT_THRESHOLDS[k]) next[k] = change[k] ?? cur[k];
  }
  sq.db
    .transaction(() => {
      sq.log({ type: 'hall.thresholds_changed', actor: owner.id, chain: [owner.id], subject: null, payload: reset ? { reset: true } : { changed: change } });
      setSetting(sq.db, SETTING, JSON.stringify(next));
    })
    .immediate();
  return thresholds(sq.db);
}
