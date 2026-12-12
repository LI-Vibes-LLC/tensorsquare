import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadPlaybook } from '../src/playbooks.js';
import { prewarmIngest, stopPrewarm } from '../src/prewarm.js';
import { createPrincipal } from '../src/principals.js';
import { insertRecord, ownerEditRecord } from '../src/records.js';
import { appFetch } from '../src/memory.js';
import { clearMemo, exportMemo, MEMO_LIMITS, memoized, pinMemo, unpinMemo } from '../src/textmemo.js';
import { createWorkItem, nextWork } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const line = (i: number) => `Message ${i}: a line of the long working session, with some detail in it.\n`;
const longText = (chars: number) => Array.from({ length: Math.ceil(chars / 70) }, (_, i) => line(i)).join('');

describe('QC327', () => {
  it("a batch whose checks can't be done off the main thread is reported failed (it isn't stored now)", async () => {
    // Here the worker can't start (its compiled file isn't beside the sources): as when it fails or times out.
    const big = JSON.stringify({ source: 'claude-code', source_ref: 's', type: 'conversation', title: 'T', body_md: 'x'.repeat(MEMO_LIMITS.minChars + 10) });
    expect((await prewarmIngest(big, 'claude-code')).outcome).toBe('failed');
    expect((await prewarmIngest('{"small":true}', 'claude-code')).outcome).toBe('none');
    await stopPrewarm();
  });

  it("a batch's results are held until it is stored, whatever the cache's size", () => {
    clearMemo();
    const texts = Array.from({ length: MEMO_LIMITS.maxEntries + 20 }, (_, i) => `${i}\n${'y'.repeat(MEMO_LIMITS.minChars)}`);
    const pin = pinMemo(texts.map((t, i) => [`n:${createHash('sha256').update(t).digest('hex')}`, i, t.length]));
    let computed = 0;
    // Other large texts checked meanwhile fill the cache; the batch's results are still there.
    for (let i = 0; i < MEMO_LIMITS.maxEntries + 5; i++) memoized('other', `${i}\n${'z'.repeat(MEMO_LIMITS.minChars)}`, () => i);
    for (const [i, t] of texts.entries()) expect(memoized('n', t, () => (computed++, -1))).toBe(i);
    expect(computed).toBe(0);
    unpinMemo(pin);
    expect(memoized('n', texts[0]!, () => (computed++, -1))).toBe(-1);
    expect(exportMemo().length).toBeLessThanOrEqual(MEMO_LIMITS.maxEntries);
    clearMemo();
  });

  it('a later part read after the record changed is refused; the reader starts again', () => {
    const { db } = makeDeps();
    const app = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const body = longText(250_000);
    const id = insertRecord(db, { kind: 'source', type: 'note', title: 'Long', source: 'manual', bodyMd: body, originKind: 'owner' });
    const p2 = appFetch(db, app, id, 'http://x')!.metadata.next_part_id as string;
    ownerEditRecord(db, id, { bodyMd: body.slice(100_000), note: 'trimmed' });
    const after = appFetch(db, app, p2, 'http://x')!;
    expect(after.metadata).toMatchObject({ changed: true, restart_id: id });
    expect(after.text).toContain('has changed since');
    expect(appFetch(db, app, `${id}#p2`, 'http://x')!.metadata).toMatchObject({ changed: true }); // no version named
  });

  it("a work record's body stays within its allowance in JavaScript's own units (emoji count twice)", () => {
    const { db } = makeDeps();
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Emoji', source: 'manual', bodyMd: '😀'.repeat(150_000), originKind: 'owner', reviewState: 'confirmed' });
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
    createWorkItem(db, 'summarize', [rec]);
    const r = nextWork(db, pb, 1).items[0]!.records[0]!;
    const max = Math.floor(pb.tokenBudget * 4 * 0.8);
    expect(r.truncated).toBe(true);
    expect(r.body.indexOf('\n\n[... truncated')).toBeLessThanOrEqual(max);
    expect(/[\uD800-\uDBFF]$/.test(r.body.slice(0, r.body.indexOf('\n\n[... truncated')))).toBe(false); // no half character
  });
});
