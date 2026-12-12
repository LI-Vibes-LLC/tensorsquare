import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { backfillReviewed } from '../src/boot.js';
import { harness, type Harness } from './helpers.js';

// QC37: the second B11 round.

let h: Harness;

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  await h.close();
});

describe('QC37', () => {
  it('QC37-1: password checks run two at a time; more at once are refused, not queued', async () => {
    const tries = await Promise.all(Array.from({ length: 6 }, () => h.api('POST', '/api/v1/session', { password: 'not the password at all', code: '000000' }, { cookie: null, csrf: null })));
    const statuses = tries.map((t) => t.status);
    expect(statuses).toContain(429);
    expect(tries.filter((t) => t.status === 429).every((t) => /Busy/.test(String(t.body.message)))).toBe(true);
    // A body too big for sign-in is refused before any check.
    expect((await h.api('POST', '/api/v1/session', { password: 'x'.repeat(5000), code: '1' }, { cookie: null, csrf: null })).status).toBe(413);
  });

  it('QC37-5: a release from before migration 31 counts as reviewed, from history', async () => {
    const builder = await h.addAgent({ name: 'Builder', vendor: 'openai' });
    const checker = await h.addAgent({ name: 'Checker', vendor: 'openai' });
    await h.tool(await h.mcp(builder.key), 'square_ask', { to: ['Checker'], text: 'the key is sk-proj-abcdefghijklmnopqrstuvwx ok' });
    const item = ((await h.api('GET', '/api/v1/today')).body as { held_items: { message_id: string; versions: { id: string }[] }[] }).held_items[0]!;
    expect((await h.api('POST', `/api/v1/held/${item.message_id}/release`, { version_id: item.versions[0]!.id })).status).toBe(200);
    // As if released before 31: no mark, and the one-time backfill not yet run.
    h.sq.db.prepare('UPDATE deliveries SET reviewed_at = NULL').run();
    h.sq.db.prepare("DELETE FROM settings WHERE k = 'reviewed_backfill'").run();
    backfillReviewed(h.sq.db, h.sq.journal);
    expect((h.sq.db.prepare('SELECT reviewed_at FROM deliveries WHERE message_id = ? AND recipient_id = ?').get(item.message_id, checker.id) as { reviewed_at: string | null }).reviewed_at).not.toBeNull();
    await h.api('PUT', '/api/v1/mediation', { from_id: builder.id, to_id: checker.id, mode: 'hold' });
    expect(((await h.tool(await h.mcp(checker.key), 'square_inbox')).items as unknown[]).length).toBe(1);
  });
});
