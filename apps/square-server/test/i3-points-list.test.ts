// I3 (QC-j1-r1-o6): the Recovery points card shows every pinned point and the newest eight others; "Show all" is
// offered only when there are more than eight others to show.
import { describe, expect, it } from 'vitest';
import { hasMore, pointsCadence, shortList } from '../../web/src/recoveryPoints.js';

const pts = (pinned: number, ordinary: number) => [
  ...Array.from({ length: pinned }, (_, i) => ({ name: `p${i}`, pinned: true })),
  ...Array.from({ length: ordinary }, (_, i) => ({ name: `o${i}`, pinned: false })),
];

describe('the Recovery points cadence (QC-j1-r2-25)', () => {
  it('says the interval in force', () => {
    expect([30, 60, 120, 5, 90, 1440].map(pointsCadence)).toEqual(['half hour', 'hour', '2 hours', '5 minutes', '90 minutes', '24 hours']);
  });
});

describe('the Recovery points short list', () => {
  it('one pin and eight others: all nine shown, nothing more to show', () => {
    const p = pts(1, 8);
    expect(shortList(p, false)).toHaveLength(9);
    expect(hasMore(p)).toBe(false);
  });
  it('one pin and nine others: the pin and eight shown, the ninth behind Show all', () => {
    const p = pts(1, 9);
    expect(shortList(p, false).map((x) => x.name)).toEqual(['p0', 'o0', 'o1', 'o2', 'o3', 'o4', 'o5', 'o6', 'o7']);
    expect(hasMore(p)).toBe(true);
    expect(shortList(p, true)).toHaveLength(10);
  });
  it('no pin: eight shown; the pin always first, wherever it was listed', () => {
    expect(hasMore(pts(0, 8))).toBe(false);
    expect(hasMore(pts(0, 9))).toBe(true);
    const mixed = [{ name: 'o0', pinned: false }, { name: 'p0', pinned: true }];
    expect(shortList(mixed, false).map((x) => x.name)).toEqual(['p0', 'o0']);
  });
});
