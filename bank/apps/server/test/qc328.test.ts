import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { splitParts } from '../src/digests.js';
import { ingestBatch, redactOriginal } from '../src/ingest.js';
import { fetchParts } from '../src/memory.js';
import { clearMemo, exportMemo, MEMO_LIMITS } from '../src/textmemo.js';
import { makeDeps } from './helpers.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const lone = (s: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

describe('QC328', () => {
  it("an original that can't be read is refused from what was kept, never scanned again", () => {
    clearMemo();
    const csv = Buffer.from(`name,value\n${'a,b\n'.repeat(MEMO_LIMITS.minChars / 4)}"unclosed,1\n`, 'utf8');
    expect(() => redactOriginal(csv, 'text/csv')).toThrow(/can't be read/);
    expect(exportMemo().some(([k, v]) => k.startsWith('redactOriginal:') && typeof v === 'object' && v !== null && 'refused' in v)).toBe(true);
    expect(() => redactOriginal(csv, 'text/csv')).toThrow(/can't be read/);
    clearMemo();
  });

  it("a large item's reference scans are done, for the exact texts the transaction reads, before it opens", () => {
    clearMemo();
    const { db, config } = makeDeps();
    const title = 'Session';
    const body = `Notes naming rec_0123456789abcdefghjkmnpqrs.\n${'A long working session, message after message.\n'.repeat(MEMO_LIMITS.minChars / 40)}`;
    // Stop at the transaction: what the cache holds then was computed before it.
    (db as unknown as { transaction: unknown }).transaction = () => () => {
      throw new Error('stopped at the transaction');
    };
    ingestBatch(db, config, JSON.stringify({ source: 'claude-code', source_ref: 's/1', type: 'conversation', title, body_md: body }), 'claude-code');
    const keys = new Set(exportMemo().map(([k]) => k));
    for (const kind of ['recordIdsIn', 'callsUncitedTool']) expect(keys.has(`${kind}:${sha(`${title}\n${body}`)}`)).toBe(true);
    clearMemo();
  });

  it('long texts are never split between the two halves of a character', () => {
    const t = `${'a'.repeat(99_999)}😀${'b'.repeat(150_000)}`;
    const parts = fetchParts(t);
    for (const p of parts) expect(lone(t.slice(p.start, p.end))).toBe(false);
    expect(parts.map((p) => t.slice(p.start, p.end)).join('')).toBe(t);
    const d = `${'c'.repeat(99_999)}😀${'d'.repeat(150_000)}`;
    const dp = splitParts(d);
    for (const p of dp) expect(lone(d.slice(p.start, p.end))).toBe(false);
    expect(dp.map((p) => d.slice(p.start, p.end)).join('')).toBe(d);
  });
});
