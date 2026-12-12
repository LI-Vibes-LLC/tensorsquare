import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { harness, type Harness } from './helpers.js';

// S5 (D22): agents report their own status. Its own claim, shown as such; it triggers nothing.

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(async () => {
  await h.close();
});

const counts = () => h.sq.db.prepare('SELECT (SELECT COUNT(*) FROM messages) AS m, (SELECT COUNT(*) FROM requests) AS r, (SELECT COUNT(*) FROM deliveries) AS d').get();

describe('S5: an agent’s own status', () => {
  it('needs_you shows on Today beside held items, with the note as the agent’s words; it triggers nothing', async () => {
    const b = await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['pull'] });
    const c = await h.mcp(b.key);
    const before = counts();
    const out = await h.tool(c, 'square_status', { state: 'needs_you', note: 'Which day should the post go out?' });
    expect(out).toMatchObject({ state: 'needs_you', note: 'Which day should the post go out?' });
    const today = (await h.api('GET', '/api/v1/today')).body.agent_needs_you as { agent: { id: string }; note: string }[];
    expect(today.map((s) => [s.agent.id, s.note])).toEqual([[b.id, 'Which day should the post go out?']]);
    expect(counts()).toEqual(before);
    await h.tool(c, 'square_status', { state: 'working', note: 'Drafting.' });
    expect((await h.api('GET', '/api/v1/today')).body.agent_needs_you).toEqual([]);
    expect(((await h.api('GET', '/api/v1/agent-status')).body.statuses as { state: string }[])[0]!.state).toBe('working');
  });

  it('goes stale: after four hours it shows as unknown and no longer needs you', async () => {
    const b = await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['pull'] });
    await h.tool(await h.mcp(b.key), 'square_status', { state: 'needs_you', note: 'Waiting.' });
    h.clock.advance(4 * 3_600_000 + 1000);
    expect((await h.api('GET', '/api/v1/today')).body.agent_needs_you).toEqual([]);
    expect(((await h.api('GET', '/api/v1/agent-status')).body.statuses as { state: string; note: string }[])[0]).toMatchObject({ state: 'unknown', note: '' });
  });

  it('refuses a secret in the note, a long note, and links to what isn’t its own; a disabled agent isn’t listed', async () => {
    const b = await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['pull'] });
    const c = await h.mcp(b.key);
    expect((await h.tool(c, 'square_status', { state: 'working', note: `key sk-proj-${'A1b2C3d4E5'.repeat(4)}` })).error).toBe('INVALID_REQUEST');
    // Too long: refused by the tool's schema, so nothing is set.
    await h.tool(c, 'square_status', { state: 'working', note: 'x'.repeat(201) }).catch(() => undefined);
    expect((await h.api('GET', '/api/v1/agent-status')).body.statuses).toEqual([]);
    expect((await h.tool(c, 'square_status', { state: 'working', thread_id: 'thr_00000000000000000000000000' })).error).toBe('NOT_FOUND');
    expect((await h.tool(c, 'square_status', { state: 'working', work_id: 'wrk_00000000000000000000000000' })).error).toBe('NOT_FOUND');
    await h.tool(c, 'square_status', { state: 'needs_you', note: 'Here.' });
    expect((await h.api('PATCH', `/api/v1/agents/${b.id}`, { status: 'disabled' })).status).toBe(200);
    expect((await h.api('GET', '/api/v1/agent-status')).body.statuses).toEqual([]);
  });
});

describe('S5: QC round 1', () => {
  it('QC1-1: a credential its lines make plain is refused, flattened or not', async () => {
    const b = await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['pull'] });
    const c = await h.mcp(b.key);
    expect((await h.tool(c, 'square_status', { state: 'working', note: 'password: |\n  Lemon42!' })).error).toBe('INVALID_REQUEST');
    expect((await h.api('GET', '/api/v1/agent-status')).body.statuses).toEqual([]);
  });

  it('QC1-2: a conversation where its message is only held can’t be linked; the sender’s can', async () => {
    const a = await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['pull'] });
    const b = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    const ca = await h.mcp(a.key);
    // Across vendors: held for the owner.
    const sent = await h.tool(ca, 'square_ask', { to: ['Fable'], text: 'Can you check this?' });
    const thread = String(sent.thread_id);
    expect((await h.tool(await h.mcp(b.key), 'square_status', { state: 'working', thread_id: thread })).error).toBe('NOT_FOUND');
    expect((await h.tool(ca, 'square_status', { state: 'working', thread_id: thread })).state).toBe('working');
  });

  it('QC1-4: Today’s count in the navigation counts an agent that needs you', async () => {
    const b = await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['pull'] });
    await h.tool(await h.mcp(b.key), 'square_status', { state: 'needs_you' });
    expect((await h.api('GET', '/api/v1/counts')).body.agent_needs_you).toBe(1);
  });
});
