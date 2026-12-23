// Results that are worked out from the very same words again and again, such as which numbers in a draft have nothing behind them.
// They are in memory only, a few hundred of each kind, and all of them go whenever something is forgotten.
import { sha } from './util.ts';

const all = new Set<Map<string, unknown>>();
/** Another list that goes with them. */
export const goes = <T>(list: Map<string, T>): Map<string, T> => (all.add(list as Map<string, unknown>), list);
export function memo<T>(most = 300): (input: unknown, make: () => T) => T {
  const had = new Map<string, unknown>();
  all.add(had);
  return (input, make) => {
    const key = sha(JSON.stringify(input));
    if (had.has(key)) return had.get(key) as T;
    const v = make();
    // The oldest one makes room.
    if (had.size >= most) had.delete(had.keys().next().value!);
    had.set(key, v);
    return v;
  };
}
export const dropMemos = () => all.forEach((m) => m.clear());
