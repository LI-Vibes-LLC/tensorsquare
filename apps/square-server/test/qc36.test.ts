import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { harness, type Harness } from './helpers.js';

// QC36: the first B11 round (and QC35's fixes).

let h: Harness;

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  await h.close();
});

describe('QC36', () => {
  it('QC36-7: a message the owner released is delivered, even after the pair was tightened to hold', async () => {
    const builder = await h.addAgent({ name: 'Builder', vendor: 'openai' });
    const checker = await h.addAgent({ name: 'Checker', vendor: 'openai' });
    // Same vendor: pass-through, but a credential in it holds it anyway.
    await h.tool(await h.mcp(builder.key), 'square_ask', { to: ['Checker'], text: 'the key is sk-proj-abcdefghijklmnopqrstuvwx ok' });
    const today = (await h.api('GET', '/api/v1/today')).body as { held_items: { message_id: string; versions: { id: string }[] }[] };
    expect(today.held_items).toHaveLength(1);
    // The owner tightens the pair, then releases the held message: reviewed, so it goes.
    expect((await h.api('PUT', '/api/v1/mediation', { from_id: builder.id, to_id: checker.id, mode: 'hold' })).status).toBe(200);
    const item = today.held_items[0]!;
    expect((await h.api('POST', `/api/v1/held/${item.message_id}/release`, { version_id: item.versions[0]!.id })).status).toBe(200);
    const inbox = (await h.tool(await h.mcp(checker.key), 'square_inbox')).items as { text: string }[];
    expect(inbox).toHaveLength(1);
    expect(inbox[0]!.text).toContain('[REDACTED');
    expect(((await h.api('GET', '/api/v1/today')).body as { held_items: unknown[] }).held_items).toHaveLength(0);
  });
});
