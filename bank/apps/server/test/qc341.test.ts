import { describe, expect, it } from 'vitest';
import { findSecrets, findSecretsBetween, TooManyToCheck } from '../src/secrets.js';
import { wordDiff } from '../src/voicediff.js';

const pad = (n: number, what: string) => Array.from({ length: n }, (_, i) => `${what} ${i}`);

describe('QC341-1: comparison is exact, whatever the size of the sets', () => {
  it('a split curl password is found below and above the old shortcut threshold', () => {
    const head = 'Ran: curl -u \\';
    const tail = 'user:TestOnly42';
    expect(findSecrets(`${head}\n${tail}`).length).toBeGreaterThan(0);
    expect(findSecretsBetween([head], [tail]).length).toBeGreaterThan(0);
    // 160 x 160 fields: past where QC340 switched to guessing which fields could start one.
    expect(findSecretsBetween([...pad(159, 'Lead engineer'), head], [...pad(159, 'Ana said so on day'), tail]).length).toBeGreaterThan(0);
    // Either side first.
    expect(findSecretsBetween([...pad(159, 'Ana said so on day'), tail], [...pad(159, 'Lead engineer'), head]).length).toBeGreaterThan(0);
  });

  it('assignments both ways, padded', () => {
    expect(findSecretsBetween([...pad(200, 'x'), 'DB_PASSWORD ='], [...pad(200, 'y'), '"TestOnly42!AB"']).length).toBeGreaterThan(0);
    expect(findSecretsBetween(pad(200, 'x'), pad(200, 'y'))).toEqual([]);
  });
});

describe('QC341-2: it stops at the first credential, and refuses what is too large to finish', () => {
  it('many heads and values: returns at once', () => {
    const heads = Array.from({ length: 300 }, (_, i) => `DB${i}_PASSWORD =`);
    const values = Array.from({ length: 300 }, (_, i) => `"TestOnly42!AB${i}"`);
    const t = Date.now();
    expect(findSecretsBetween(heads, values).length).toBeGreaterThan(0);
    expect(Date.now() - t).toBeLessThan(200);
  });

  it('beyond its bound it throws rather than pass unchecked', () => {
    expect(() => findSecretsBetween(pad(1000, 'a'), pad(1000, 'b'))).toThrow(TooManyToCheck);
    expect(() => findSecretsBetween(pad(10, 'a'), pad(10, 'b'), 100)).toThrow(TooManyToCheck);
  });
});

describe('QC341-4: identical long posts show no changes', () => {
  it('one unchanged span, and a change in the middle of a long post is shown where it is', () => {
    const long = 'word '.repeat(1400).trim();
    expect(wordDiff(long, long)).toEqual([{ op: 'same', text: long }]);
    const changed = long.replace('word word word', 'word bird word');
    const parts = wordDiff(long, changed);
    expect(parts.filter((p) => p.op !== 'same').map((p) => p.text.trim())).toEqual(['word', 'bird']);
    expect(parts.map((p) => (p.op === 'add' ? '' : p.text)).join('')).toBe(long);
  });
});
