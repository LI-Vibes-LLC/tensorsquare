import { afterEach, describe, expect, it, vi } from 'vitest';

// TensorSquare fork (docs/fork-ledger.md): a package's original inside a Square is left out before it is parsed when it
// is too large or holds too much structure for the Bank's memory (QC80-1, square/originals.ts).

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function load(square: boolean) {
  vi.stubEnv('TB_SQUARE_MODE', square ? '1' : '');
  vi.resetModules();
  return import('../src/square/originals.js');
}

describe('squareOriginalRefused', () => {
  it('leaves out a JSON original of millions of values (objects, numbers, JSON Lines), and one too large', async () => {
    const o = await load(true);
    const many = Buffer.from(`[${'{},'.repeat(o.SQUARE_ORIGINAL_LIMITS.units)}{}]`);
    expect(many.length).toBeLessThan(o.SQUARE_ORIGINAL_LIMITS.bytes);
    expect(o.squareOriginalRefused(many, 'application/json')).toBe(true);
    expect(o.squareOriginalRefused(many, 'application/x-ndjson')).toBe(true);
    // QC81-1: numbers, each kept exactly as written (an object apiece), and scalar JSON Lines records.
    const zeros = Buffer.from(`[${'0,'.repeat(o.SQUARE_ORIGINAL_LIMITS.units)}0]`);
    expect(zeros.length).toBeLessThan(o.SQUARE_ORIGINAL_LIMITS.bytes);
    expect(o.squareOriginalRefused(zeros, 'application/json')).toBe(true);
    expect(o.squareOriginalRefused(Buffer.from('1\n'.repeat(o.SQUARE_ORIGINAL_LIMITS.units + 1)), 'application/x-ndjson')).toBe(true);
    expect(o.squareOriginalRefused(Buffer.alloc(o.SQUARE_ORIGINAL_LIMITS.bytes + 1, 0x61), 'text/plain')).toBe(true);
    // A table of millions of cells, too.
    expect(o.squareOriginalRefused(Buffer.from(','.repeat(o.SQUARE_ORIGINAL_LIMITS.units + 1)), 'text/csv')).toBe(true);
  });

  it('keeps an ordinary original', async () => {
    const o = await load(true);
    const conv = Buffer.from(JSON.stringify(Array.from({ length: 2000 }, (_, i) => ({ id: i, title: `Conversation ${i}`, messages: [{ role: 'user', text: 'hello' }] }))));
    expect(o.squareOriginalRefused(conv, 'application/json')).toBe(false);
    expect(o.squareOriginalRefused(Buffer.from('a,b\n1,2\n'), 'text/csv')).toBe(false);
    expect(o.squareOriginalRefused(Buffer.from('{[{[ in plain text'.repeat(100_000)), 'text/markdown')).toBe(false);
  });

  it('changes nothing in plain TensorBank', async () => {
    const o = await load(false);
    expect(o.squareOriginalRefused(Buffer.from(`[${'{},'.repeat(2_000_000)}{}]`), 'application/json')).toBe(false);
  });
});
