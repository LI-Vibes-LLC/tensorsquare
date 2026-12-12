import { SquareError } from '@tensorsquare/contracts';
import type { Principal } from '../../principals.js';
import type { Square } from '../../square.js';

// Seams to the other lanes' rounds (H6). Each is a registry with a default that answers "not available yet":
// integration registers the real ones (one line each), and the tests register stand-ins.
//
//  - Plans (lane B, H3, hall/shape/): changes a suggestion makes to a plan (an edge contract's autonomy, a loop's caps, a
//    reviewer added, a node's agent swapped, a fan-out ladder, a role's brief). A PlanChanger reads a plan target's value,
//    writes one (in the caller's transaction), and says whether a change widens what happens without the owner.
//  - The bench (lane C, H4): "Try it on the bench first".
//  - Analyst cards (lane C, H7): they come in through proposeSuggestion (hall/improve/suggestions.ts), which this module
//    doesn't need to know.

export interface PlanTarget {
  kind: 'plan';
  /** What in the plan: 'edge_contract', 'loop_cap', 'add_reviewer', 'swap_agent', 'ladder', 'brief'. */
  what: string;
  /** Ids the plan module understands (plan, edge, loop, node), as strings. */
  ref: Record<string, string>;
  /** The change in words, as the plan module says it (integration 4): what, before, after. */
  words?: { what: string; before: string; after: string };
}

export interface PlanChanger {
  read(sq: Square, t: PlanTarget): unknown;
  /** Writes in the caller's transaction; `confirm` is the owner's fresh confirmation, asked where the plan widens (H-3). */
  write(sq: Square, owner: Principal, t: PlanTarget, value: unknown, confirm?: () => void): void;
  widens(t: PlanTarget, from: unknown, to: unknown): boolean;
  /**
   * Integration 4: a card as the detectors made it, made concrete by the plan module where it can be: a plan card's change
   * with its plan before and after, and a pair's mode that a plan in force sets turned into a change to that plan (so
   * the Square and the plan never disagree). Returns the card unchanged where it has nothing to add.
   */
  /** Null: the card is not offered (a pair a plan holds whose plan can't take the change: QC-b1-1, never a raw pair change). */
  shape?(sq: Square, card: ShapeableCard): ShapeableCard | null;
}

/** The parts of a suggestion card the plan module reads and may rewrite (hall/improve/kinds.ts Proposed). */
export interface ShapeableCard {
  kind: string;
  layer: number;
  subject: string;
  card: { changes: { target: { kind: string } & Record<string, unknown>; before: unknown; after: unknown }[]; plan?: boolean } & Record<string, unknown>;
}

export interface BenchSeam {
  /** Starts a bench comparison of the suggestion's change (within the test budget); returns what the owner can follow. */
  tryOnBench(sq: Square, owner: Principal, suggestion: { id: string; kind: string; card: unknown }): { comparison_id: string };
}

// Integration 4: the joined modules install themselves (hall/joins.ts) as the defaults; a registration (a test's
// stand-in) overrides them, and registering null goes back to the default.
let plansDefault: PlanChanger | null = null;
let benchDefault: BenchSeam | null = null;
let plans: PlanChanger | null = null;
let bench: BenchSeam | null = null;

export const PLANS_MISSING = 'Plans come with TensorHall’s Shape round: this change can be applied once they are in.';
export const BENCH_MISSING = 'The test bench comes with TensorHall’s Prove round: try it there once it is in.';

export function installDefaults(d: { plans?: PlanChanger; bench?: BenchSeam }): void {
  if (d.plans) plansDefault = d.plans;
  if (d.bench) benchDefault = d.bench;
}
export function registerPlanChanger(p: PlanChanger | null): void {
  plans = p;
}
export function registerBench(b: BenchSeam | null): void {
  bench = b;
}
const currentPlans = (): PlanChanger | null => plans ?? plansDefault;
const currentBench = (): BenchSeam | null => bench ?? benchDefault;
export const planChangerAvailable = (): boolean => currentPlans() !== null;
export const benchAvailable = (): boolean => currentBench() !== null;

export function planChanger(): PlanChanger {
  const p = currentPlans();
  if (!p) throw new SquareError('CONFLICT', PLANS_MISSING);
  return p;
}
export function benchSeam(): BenchSeam {
  const b = currentBench();
  if (!b) throw new SquareError('CONFLICT', BENCH_MISSING);
  return b;
}
