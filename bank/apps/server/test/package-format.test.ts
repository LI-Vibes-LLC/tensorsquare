import { describe, expect, it } from 'vitest';
import { PACKAGE_COLUMNS } from '../src/package-format.js';
import { makeDeps } from './helpers.js';

// The package's contract (package-format.ts, CQ400-1): every column of every table a package draws on is decided,
// carried or not (with why), so one added later can't be silently left behind or silently carried.
describe('package format', () => {
  it('names every column of each table it draws on, carried or not, and nothing else', () => {
    const { db } = makeDeps();
    const problems: string[] = [];
    for (const [table, c] of Object.entries(PACKAGE_COLUMNS)) {
      const actual = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((x) => x.name);
      if (!actual.length) problems.push(`${table}: no such table`);
      const named = [...c.carried, ...Object.keys(c.not)];
      for (const col of actual) if (!named.includes(col)) problems.push(`${table}.${col}: neither carried nor named as not carried`);
      for (const col of named) if (!actual.includes(col)) problems.push(`${table}.${col}: named, but the table has no such column`);
      for (const col of c.carried) if (col in c.not) problems.push(`${table}.${col}: both carried and not`);
    }
    expect(problems).toEqual([]);
  });
});
