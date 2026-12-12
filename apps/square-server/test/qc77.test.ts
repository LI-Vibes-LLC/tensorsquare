import { afterEach, describe, expect, it } from 'vitest';
import { extract, malformedAnswer } from '../src/worker.js';
import { agentMessage, harness, recordingAgent, type Harness, type RecordingAgent } from './helpers.js';

// QC77: the B24 round's fixes that the server holds (QC77-2..4's registry is checked in b24.test.ts).

let h: Harness | undefined;
const endpoints: RecordingAgent[] = [];

afterEach(async () => {
  for (const e of endpoints.splice(0)) await e.close();
  await h?.close();
  h = undefined;
});

describe('QC77-5: a malformed A2A answer', () => {
  it('is refused, never read', () => {
    const broken = { task: { id: 't', status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [null] } };
    expect(malformedAnswer(broken)).toBe('an artifact that is not an object');
    expect(extract(broken)).toMatchObject({ ok: false });
    for (const bad of [
      { task: { id: 't', status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [{ parts: 'text' }] } },
      { task: { id: 't', status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [{ parts: [null] }] } },
      { task: { id: 't', status: { state: 'TASK_STATE_COMPLETED' }, artifacts: 'x' } },
      { task: { id: 't', status: { state: 'TASK_STATE_COMPLETED', message: 7 } } },
      { message: { parts: [{ text: 'a' }, null] } },
      { message: null },
    ]) {
      expect(malformedAnswer(bad), JSON.stringify(bad)).not.toBeNull();
      expect(() => extract(bad)).not.toThrow();
      expect(extract(bad), JSON.stringify(bad)).toMatchObject({ ok: false });
    }
    // Well formed answers are read as before.
    expect(malformedAnswer(agentMessage('fine'))).toBeNull();
    expect(extract({ task: { id: 't', status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [{ parts: [{ text: 'done' }] }] } })).toMatchObject({ ok: true, text: 'done' });
    expect(extract(null)).toBeNull();
  });

  it('fails its own push, counted and retried, and the others in the batch still go', async () => {
    h = await harness();
    const broken = await recordingAgent(() => ({ task: { id: 'remote-broken', status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [null] } }));
    const fine = await recordingAgent((text) => agentMessage(`Nova on: ${text}`));
    endpoints.push(broken, fine);
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    const grok = await h.addAgent({ name: 'Grok', vendor: 'anthropic', reachability: ['a2a_push'], a2a_url: broken.url });
    const nova = await h.addAgent({ name: 'Nova', vendor: 'anthropic', reachability: ['a2a_push'], a2a_url: fine.url });
    broken.token = grok.deliveryToken!;
    fine.token = nova.deliveryToken!;
    const f = await h.mcp(fable.key);
    const ask = await h.tool(f, 'square_ask', { to: ['Grok', 'Nova'], text: 'are you there' });
    expect(ask.error, JSON.stringify(ask)).toBeUndefined();
    const delivery = (id: string) => h!.sq.db.prepare('SELECT state, attempts, reason FROM deliveries WHERE recipient_id = ?').get(id) as { state: string; attempts: number; reason: string | null };

    const report = await h.worker.network();
    expect(report.errors).toEqual([]);
    expect(broken.received).toHaveLength(1);
    expect(fine.received).toHaveLength(1);
    // The malformed answer: this push failed, its attempt counted, to be tried again.
    expect(delivery(grok.id)).toMatchObject({ state: 'queued', attempts: 1 });
    expect(delivery(grok.id).reason).toContain('malformed');
    // The other delivery in the same batch went, and its answer came back.
    expect(delivery(nova.id).state).not.toBe('queued');
    const inbox = (await h.tool(f, 'square_inbox')).items as { text: string }[];
    expect(inbox.map((i) => i.text)).toContain('Nova on: are you there');

    // Retried after its backoff, and counted again.
    h.clock.advance(60_000);
    await h.worker.maintain();
    await h.worker.network();
    expect(broken.received).toHaveLength(2);
    expect(delivery(grok.id)).toMatchObject({ state: 'queued', attempts: 2 });
  });
});
