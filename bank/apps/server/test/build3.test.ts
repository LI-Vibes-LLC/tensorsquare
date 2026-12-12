import { describe, expect, it } from 'vitest';
import { createPrincipal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { appFetch, fetchParts, MEMORY_LIMITS } from '../src/memory.js';
import { findSecrets, redactSecrets } from '../src/secrets.js';
import { clearMemo, exportMemo, importMemo, MEMO_LIMITS, memoized } from '../src/textmemo.js';
import { recordIdsIn } from '../src/textrefs.js';
import { makeDeps } from './helpers.js';

const line = (i: number) => `Message ${i}: a line of the long working session, with some detail in it.\n`;
const longText = (chars: number) => Array.from({ length: Math.ceil(chars / 70) }, (_, i) => line(i)).join('');

describe('Build 3: long records in parts', () => {
  it('split at line breaks near the size, every character in exactly one part', () => {
    const t = longText(350_000);
    const parts = fetchParts(t);
    expect(parts.length).toBe(4);
    expect(parts[0]!.start).toBe(0);
    expect(parts.at(-1)!.end).toBe(t.length);
    for (let i = 1; i < parts.length; i++) expect(parts[i]!.start).toBe(parts[i - 1]!.end);
    for (const p of parts.slice(0, -1)) {
      expect(t[p.end - 1]).toBe('\n');
      expect(p.end - p.start).toBeLessThanOrEqual(MEMORY_LIMITS.fetchMaxChars);
      expect(p.end - p.start).toBeGreaterThan(MEMORY_LIMITS.fetchMaxChars * 0.8);
    }
    expect(fetchParts('')).toEqual([{ start: 0, end: 0 }]);
  });

  it('fetch reads a long record a part at a time; each part names the next; one past the last is not there', () => {
    const { db } = makeDeps();
    const app = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const body = longText(250_000);
    const id = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Session', source: 'claude-code', bodyMd: body, originKind: 'source' });
    const first = appFetch(db, app, id, 'http://x')!;
    const p2 = first.metadata.next_part_id as string;
    expect(p2).toMatch(new RegExp(`^${id}#p2\\.[0-9a-z]{8}$`));
    expect(first.metadata).toMatchObject({ truncated: true, part: 1, parts: 3 });
    expect(first.text).toContain(`fetch ${p2} for the next part`);
    const parts = fetchParts(body);
    const second = appFetch(db, app, p2, 'http://x')!;
    expect(second.text).toContain(body.slice(parts[1]!.start, parts[1]!.start + 200));
    expect(second.text.startsWith('[Part 2 of 3.]')).toBe(true);
    const p3 = second.metadata.next_part_id as string;
    const last = appFetch(db, app, p3, 'http://x')!;
    expect(last.metadata).toMatchObject({ part: 3, next_part_id: null });
    expect(last.text).not.toContain('for the next part');
    expect(appFetch(db, app, p3.replace('#p3', '#p4'), 'http://x')).toBeUndefined();
    expect(appFetch(db, app, `${id}#p0`, 'http://x')).toBeUndefined();
    const short = insertRecord(db, { kind: 'source', type: 'note', title: 'Short', source: 'manual', bodyMd: 'Short text.', originKind: 'owner' });
    expect(appFetch(db, app, short, 'http://x')!.metadata).toMatchObject({ truncated: false });
    expect(appFetch(db, app, short, 'http://x')!.metadata).not.toHaveProperty('part');
  });
});

describe('Build 3: large texts checked once', () => {
  it('keeps the answers for large texts by hash; callers get copies; results move between threads intact', () => {
    clearMemo();
    const big = `${longText(MEMO_LIMITS.minChars + 1000)}password = "hunter2hunter2hunter2"\n`;
    const a = findSecrets(big);
    expect(a.length).toBeGreaterThan(0);
    a.push('changed by a caller');
    expect(findSecrets(big)).not.toContain('changed by a caller');
    const r = redactSecrets(big);
    expect(r.text).not.toContain('hunter2hunter2');
    expect(redactSecrets(big)).toEqual(r);
    recordIdsIn(big);
    const kinds = exportMemo().map(([k]) => k.split(':')[0]);
    expect(kinds).toEqual(expect.arrayContaining(['findSecrets', 'redactSecrets', 'recordIdsIn']));
    // Small texts aren't kept.
    findSecrets('short password = "hunter2hunter2hunter2"');
    expect(exportMemo().length).toBe(kinds.length);
    // As from another thread: a Buffer arrives as a Uint8Array and is made a Buffer again.
    const entries = exportMemo();
    clearMemo();
    importMemo([...entries, ['redactOriginal:text/plain:abc', { bytes: new Uint8Array([104, 105]), count: 0 }, 2]]);
    expect(findSecrets(big)).toEqual(a.slice(0, -1));
    let computed = 0;
    expect(memoized('x', big, () => ++computed)).toBe(1);
    expect(memoized('x', big, () => ++computed)).toBe(1);
    clearMemo();
  });

  it('keeps at most the set number of entries, the least recently used going first', () => {
    clearMemo();
    const texts = Array.from({ length: MEMO_LIMITS.maxEntries + 3 }, (_, i) => `${i}\n${'x'.repeat(MEMO_LIMITS.minChars)}`);
    for (const t of texts) memoized('n', t, () => t.length);
    expect(exportMemo().length).toBe(MEMO_LIMITS.maxEntries);
    clearMemo();
  });
});
