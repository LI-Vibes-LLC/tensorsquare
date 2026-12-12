/** How often points are made, in words (QC-j1-r2-25): "half hour", "hour", "2 hours", else minutes. */
export function pointsCadence(minutes: number): string {
  if (minutes === 30) return 'half hour';
  if (minutes === 60) return 'hour';
  if (minutes % 60 === 0) return `${minutes / 60} hours`;
  return `${minutes} minutes`;
}

/** How many ordinary recovery points the Recovery points card shows before "Show all". */
export const SHORT = 8;

/** The card's list: everything when `all`; otherwise every pinned point, then the newest eight others. */
export function shortList<T extends { pinned: boolean }>(points: T[], all: boolean): T[] {
  if (all) return points;
  return [...points.filter((p) => p.pinned), ...points.filter((p) => !p.pinned).slice(0, SHORT)];
}

/** Whether "Show all" has anything more to show (QC-j1-r1-o6): more than eight ordinary points, pins not counted. */
export function hasMore(points: { pinned: boolean }[]): boolean {
  return points.filter((p) => !p.pinned).length > SHORT;
}
