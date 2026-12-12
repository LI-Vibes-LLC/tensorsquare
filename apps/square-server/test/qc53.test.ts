import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getPrincipal } from '../src/principals.js';
import { harness, type Harness } from './helpers.js';

// QC53: the third B16 round. The B16 findings are in b16.test.ts.

let h: Harness;

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  await h.close();
});

describe('QC53-2', () => {
  it('an inbox hands over what fits in one answer and leaves the rest waiting, none lost', async () => {
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    const big = 'x'.repeat(60_000);
    for (let i = 0; i < 40; i++) {
      const r = await h.api('POST', '/api/v1/threads', { to: [fable.id], text: `${i} ${big}` });
      expect(r.status, JSON.stringify(r.body).slice(0, 200)).toBeLessThan(300);
    }
    const me = getPrincipal(h.sq.db, fable.id)!;
    const first = h.sq.inbox(me, { limit: 50 });
    expect(first.length).toBeGreaterThan(0);
    expect(first.length).toBeLessThan(40);
    let seen = first.length;
    for (let i = 0; i < 10 && seen < 40; i++) seen += h.sq.inbox(me, { limit: 50 }).length;
    expect(seen).toBe(40);
  }, 60_000);
});
