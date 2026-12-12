import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { doctorReport } from '../src/mcp/server.js';
import { getPrincipal } from '../src/principals.js';
import { harness, type Harness } from './helpers.js';

// QC51: the first B16 round (and the QC50 re-checks). The B16 findings are in b16.test.ts.

let h: Harness;

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  await h.close();
});

describe('QC51-1', () => {
  it('a guest addressed in a conversation an agent is in, but not shown to it, doesn’t change what the doctor says it may do', async () => {
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    const grok = await h.addAgent({ name: 'Grok Bot', vendor: 'xai' });
    const inv = await h.api('POST', '/api/v1/invites', { label: 'Guest', roster: [grok.id], verbs: ['message.ask'], mediation: 'hold', min_level: 0 });
    const joined = await fetch(`${h.base}/api/public/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ invite: inv.body.code, agent: { name: 'Guest Bot', vendor: 'openai' } }) });
    expect(joined.status).toBe(201);
    const guestId = (h.sq.db.prepare("SELECT id FROM principals WHERE kind = 'guest'").get() as { id: string }).id;
    const me = getPrincipal(h.sq.db, fable.id)!;
    const widened = { ...me, rules: [...me.rules, { effect: 'allow' as const, action: 'message.propose_edit', target: 'kind:guest' }] };
    const before = doctorReport(h.sq, widened as never).may;
    // The owner writes to Fable and the guest in one conversation: Fable sees the owner's message, not whom else it went to.
    const t = await h.api('POST', '/api/v1/threads', { to: [fable.id, guestId], text: 'Hello both' });
    expect(t.status, JSON.stringify(t.body)).toBeLessThan(300);
    expect(doctorReport(h.sq, widened as never).may).toEqual(before);
  });
});
