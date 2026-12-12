import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SquareError } from '@tensorsquare/contracts';
import { checkAgentUrl, getPrincipal } from '../src/principals.js';
import { harness, recordingAgent, type Harness, type RecordingAgent } from './helpers.js';

// Regressions for QC round 1 (server side). History-side ones are in packages/history/test.

let h: Harness;
let grokEndpoint: RecordingAgent;
let fable: { id: string; key: string };
let grok: { id: string; key: string; deliveryToken: string | null };

beforeEach(async () => {
  h = await harness();
  grokEndpoint = await recordingAgent((text) => ({ message: { messageId: 'g1', role: 'ROLE_AGENT', parts: [{ text: `Grok: ${text}` }] } }));
  fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
  grok = await h.addAgent({ name: 'Grok Bot', vendor: 'xai', reachability: ['a2a_push'], a2a_url: grokEndpoint.url });
  grokEndpoint.token = grok.deliveryToken!;
});

afterEach(async () => {
  await grokEndpoint.close();
  await h.close();
});

type Held = { message_id: string; versions: { id: string; body: string }[] };
const held = async () => (await h.api('GET', '/api/v1/held')).body.items as Held[];

describe('QC1', () => {
  it('QC1-3: a widening change is admitted to history before it takes effect', async () => {
    const before = h.sq.journal.status().head_seq;
    const append = h.sq.journal.append.bind(h.sq.journal);
    h.sq.journal.append = () => {
      throw new Error('disk full');
    };
    const r = await h.api('PATCH', `/api/v1/agents/${fable.id}`, { rules_rev: await h.rulesRev(fable.id), rules: [{ effect: 'allow', action: '*', target: '*' }] });
    h.sq.journal.append = append;
    expect(r.status).toBe(500);
    expect(getPrincipal(h.sq.db, fable.id)!.rules).not.toContainEqual({ effect: 'allow', action: '*', target: '*' });
    expect(h.sq.journal.status().head_seq).toBe(before);
  });

  it('QC1-4: reject is not held up by a release waiting for custody, and the release then aborts', async () => {
    const f = await h.mcp(fable.key);
    await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'needs a decision' });
    const [item] = await held();
    let unblock!: () => void;
    const put = h.sq.journal.custody.putSegment.bind(h.sq.journal.custody);
    h.sq.journal.custody.putSegment = async (o) => {
      await new Promise<void>((r) => (unblock = r));
      return put(o);
    };
    const release = h.api('POST', `/api/v1/held/${item!.message_id}/release`, { version_id: item!.versions[0]!.id });
    await new Promise((r) => setTimeout(r, 100));
    const rej = await h.api('POST', `/api/v1/held/${item!.message_id}/reject`, {});
    expect(rej.status).toBe(200);
    h.sq.journal.custody.putSegment = put;
    unblock();
    expect((await release).body.error).toBe('CONFLICT');
    await h.worker.tick();
    expect(grokEndpoint.received).toHaveLength(0);
    const types = h.sq.journal.list({ limit: 50 }).map((e) => e.type);
    expect(types).toContain('mediation.release_aborted');
  });

  it('QC1-5: an approval is bound to the version reviewed', async () => {
    const claude = await h.addAgent({ name: 'Claude Code', vendor: 'openai', reachability: ['pull'] });
    const f = await h.mcp(fable.key);
    await h.tool(f, 'square_ask', { to: ['Grok Bot', 'Claude Code'], text: 'the original' });
    const [item] = await held();
    const original = item!.versions[0]!.id;
    // One screen edits for Grok; a stale screen then approves the original for Claude Code.
    await h.api('POST', `/api/v1/held/${item!.message_id}/release`, { version_id: original, text: 'an edit for grok', recipients: [grok.id] });
    await h.api('POST', `/api/v1/held/${item!.message_id}/release`, { version_id: original, recipients: [claude.id] });
    const c = await h.mcp(claude.key);
    expect(((await h.tool(c, 'square_inbox')).items as { text: string }[])[0]!.text).toBe('the original');
    expect((await h.api('POST', `/api/v1/held/${item!.message_id}/release`, { version_id: 'ver_00000000000000000000000000' })).status).toBe(404);
  });

  it('QC1-6: a push is not sent once its recipient is disabled', async () => {
    await h.api('PUT', '/api/v1/mediation', { from_id: fable.id, to_id: grok.id, mode: 'pass_through' });
    const f = await h.mcp(fable.key);
    await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'one' });
    await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'two' });
    // Disabled after the batch was read: the worker re-checks before each send.
    const due = h.sq.duePushes.bind(h.sq);
    h.sq.duePushes = (n?: number) => {
      const rows = due(n);
      h.sq.db.prepare("UPDATE principals SET status = 'disabled' WHERE id = ?").run(grok.id);
      return rows;
    };
    await h.worker.tick();
    expect(grokEndpoint.received).toHaveLength(0);
  });

  it('QC1-7: task reads are paused too', async () => {
    const claude = await h.addAgent({ name: 'Claude Code', vendor: 'anthropic', reachability: ['pull'] });
    const sent = await h.a2a(fable.key, claude.id, 'SendMessage', { message: { messageId: 'p1', role: 'ROLE_USER', parts: [{ text: 'status?' }] } });
    await h.api('POST', '/api/v1/pause', { paused: true });
    const t = await h.a2a(fable.key, claude.id, 'GetTask', { id: sent.body.result.task.id });
    expect(t.body.error?.data?.[0]?.reason).toBe('PAUSED');
  });

  it('QC1-8: denying read access stops the inbox and task reads as well as thread reads', async () => {
    const claude = await h.addAgent({ name: 'Claude Code', vendor: 'anthropic', reachability: ['pull'] });
    const f = await h.mcp(fable.key);
    const sent = await h.a2a(claude.key, fable.id, 'SendMessage', { message: { messageId: 'r1', role: 'ROLE_USER', parts: [{ text: 'for fable' }] } });
    await h.api('PATCH', `/api/v1/agents/${fable.id}`, { rules_rev: await h.rulesRev(fable.id), rules: [{ effect: 'allow', action: 'message.ask', target: '*' }, { effect: 'deny', action: 'tag:read', target: '*' }] });
    // Nothing is readable: reads are decided per sender (QC3-11), so the inbox is empty rather than an error.
    expect((await h.tool(f, 'square_inbox')).items).toEqual([]);
    expect((await h.a2a(fable.key, claude.id, 'GetTask', { id: sent.body.result.task.id })).body.error?.code).toBe(-32001);
  });

  it('QC1-9: literal private addresses are refused like private names', () => {
    for (const url of ['https://100.64.0.1/a2a', 'https://[::ffff:127.0.0.1]/a2a', 'https://10.0.0.2/x', 'https://[fd00::1]/a2a', 'https://box.internal/a2a']) {
      expect(() => checkAgentUrl(url, false)).toThrow(/public address/);
    }
    expect(checkAgentUrl('https://agent.example.com/a2a', false)).toBe('https://agent.example.com/a2a');
  });

  it('QC1-11: an answer refused for a moment (custody lag) is kept and admitted later', async () => {
    await h.api('PUT', '/api/v1/mediation', { from_id: fable.id, to_id: grok.id, mode: 'pass_through' });
    await h.api('PUT', '/api/v1/mediation', { from_id: grok.id, to_id: fable.id, mode: 'pass_through' });
    const f = await h.mcp(fable.key);
    await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'are you there' });
    const lag = h.sq.journal.assertLagWithinBounds.bind(h.sq.journal);
    let refuse = true;
    h.sq.journal.assertLagWithinBounds = () => {
      if (refuse && new Error().stack?.includes('admitAnswers')) throw new SquareError('CUSTODY_LAG', 'lag');
      lag();
    };
    await h.worker.network();
    expect(grokEndpoint.received).toHaveLength(1);
    expect((await h.tool(f, 'square_inbox')).items).toEqual([]);
    refuse = false;
    h.clock.advance(10_000);
    await h.worker.tick();
    expect(((await h.tool(f, 'square_inbox')).items as { text: string }[])[0]!.text).toBe('Grok: are you there');
  });

  it('QC1-15: a credential is never stored, in the message or in history', async () => {
    const f = await h.mcp(fable.key);
    await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'the key is sk-proj-abcdefghijklmnopqrstuvwx ok' });
    const rows = JSON.stringify(h.sq.db.prepare('SELECT body FROM message_versions').all());
    expect(rows).not.toContain('sk-proj-abcdefghijklmnopqrstuvwx');
    expect(JSON.stringify(h.sq.journal.list({ limit: 50 }))).not.toContain('sk-proj-abcdefghijklmnopqrstuvwx');
    expect(rows).toContain('[REDACTED: API key]');
  });

  it('QC1-16/17: what an agent can see of a thread and its requests follows what reached it', async () => {
    const claude = await h.addAgent({ name: 'Claude Code', vendor: 'anthropic', reachability: ['pull'] });
    const f = await h.mcp(fable.key);
    const c = await h.mcp(claude.key);
    // Fable asks Claude (passes) and, in the same thread, Grok (held, then expires): Claude must not learn of Grok.
    const ask = await h.tool(f, 'square_ask', { to: ['Claude Code'], text: 'first' });
    const grokAsk = await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'second, private', thread_id: ask.thread_id });
    await h.tool(c, 'square_inbox');
    const view = await h.tool(c, 'square_thread_read', { thread_id: ask.thread_id });
    expect((view.thread as { participants: string[] }).participants.sort()).toEqual([claude.id, fable.id].sort());
    h.clock.advance(25 * 3_600_000);
    await h.worker.maintain();
    const g = await h.mcp(grok.key);
    void g;
    const reqId = (grokAsk.requests as { id: string }[])[0]!.id;
    const t = await h.a2a(grok.key, fable.id, 'GetTask', { id: reqId });
    expect(t.body.error?.code).toBe(-32001);
  });

  it('QC1-26: a lapsed lease puts the request back in the inbox', async () => {
    const claude = await h.addAgent({ name: 'Claude Code', vendor: 'anthropic', reachability: ['pull'] });
    const f = await h.mcp(fable.key);
    const c = await h.mcp(claude.key);
    await h.tool(f, 'square_ask', { to: ['Claude Code'], text: 'take this' });
    expect(((await h.tool(c, 'square_inbox', { claim: true })).items as unknown[]).length).toBe(1);
    expect((await h.tool(c, 'square_inbox')).items).toEqual([]);
    h.clock.advance(31 * 60_000);
    await h.worker.tick();
    const again = (await h.tool(c, 'square_inbox', { claim: true })).items as { request: { state: string } }[];
    expect(again[0]!.request.state).toBe('claimed');
  });

  it('QC1-27: a request past its 24 hours cannot be answered, even before a sweep', async () => {
    const claude = await h.addAgent({ name: 'Claude Code', vendor: 'anthropic', reachability: ['pull'] });
    const f = await h.mcp(fable.key);
    const c = await h.mcp(claude.key);
    await h.tool(f, 'square_ask', { to: ['Claude Code'], text: 'old question' });
    const item = ((await h.tool(c, 'square_inbox')).items as { request: { id: string } }[])[0]!;
    h.clock.advance(25 * 3_600_000);
    await h.worker.maintain(); // custody catches up; history is fine
    expect((await h.tool(c, 'square_reply', { request_id: item.request.id, text: 'late' })).error).toBe('CONFLICT');
  });

  it('QC1-32/33: idempotency binds the whole command; loops are per thread', async () => {
    const claude = await h.addAgent({ name: 'Claude Code', vendor: 'anthropic', reachability: ['pull'] });
    void claude;
    const f = await h.mcp(fable.key);
    await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'same words', idempotency_key: 'k' });
    expect((await h.tool(f, 'square_ask', { to: ['Claude Code'], text: 'same words', idempotency_key: 'k' })).error).toBe('CONFLICT');
    // The same routine question to someone else, in another conversation, is not a loop.
    expect((await h.tool(f, 'square_ask', { to: ['Claude Code'], text: 'same words' })).error).toBeUndefined();
  });

  it('QC1-35: messages to the owner cannot be given a mediation mode', async () => {
    const owner = h.sq.ownerId();
    expect((await h.api('PUT', '/api/v1/mediation', { from_id: fable.id, to_id: owner, mode: 'hold' })).status).toBe(400);
    const pairs = (await h.api('GET', '/api/v1/mediation')).body.pairs as { to_id: string }[];
    expect(pairs.some((p) => p.to_id === owner)).toBe(false);
  });
});

describe('PC witness commands', () => {
  it('lists sealed segments with the digest of what custody holds, and records what the PC reports', async () => {
    const f = await h.mcp(fable.key);
    await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'witness me' });
    h.clock.advance(11_000);
    await h.worker.tick();
    const list = await h.sq.journal.witnessList();
    expect(list.length).toBeGreaterThan(0);
    const raw = await h.sq.journal.custody.rawSegment(list[0]!.id);
    const { createHash } = await import('node:crypto');
    expect(createHash('sha256').update(raw!).digest('hex')).toBe(list[0]!.digest);
    h.sq.recordWitness({ held: 1, copied: 1, problems: 0 });
    expect((await h.api('GET', '/api/v1/activity/status')).body.witness).toMatchObject({ held: 1, problems: 0 });
  });
});

describe('QC72: a release waits on its session', () => {
  it('QC72-2: a sign-out while releases wait releases nothing, queued or past custody', async () => {
    const claude = await h.addAgent({ name: 'Claude Code', vendor: 'openai', reachability: ['pull'] });
    const f = await h.mcp(fable.key);
    await h.tool(f, 'square_ask', { to: ['Grok Bot', 'Claude Code'], text: 'needs a decision' });
    const [item] = await held();
    let unblock!: () => void;
    const put = h.sq.journal.custody.putSegment.bind(h.sq.journal.custody);
    h.sq.journal.custody.putSegment = async (o) => {
      await new Promise<void>((r) => (unblock = r));
      return put(o);
    };
    const first = h.api('POST', `/api/v1/held/${item!.message_id}/release`, { version_id: item!.versions[0]!.id, recipients: [grok.id] });
    await new Promise((r) => setTimeout(r, 100));
    const second = h.api('POST', `/api/v1/held/${item!.message_id}/release`, { version_id: item!.versions[0]!.id, recipients: [claude.id] });
    await new Promise((r) => setTimeout(r, 100));
    h.sq.db.prepare('DELETE FROM sessions').run();
    h.sq.journal.custody.putSegment = put;
    unblock();
    expect((await first).status).toBe(401);
    expect((await second).status).toBe(401);
    const states = h.sq.db.prepare('SELECT state FROM deliveries WHERE message_id = ?').all(item!.message_id) as { state: string }[];
    expect(states.map((s) => s.state)).toEqual(['held', 'held']);
    expect(h.sq.journal.list({ limit: 50 }).map((e) => e.type)).toContain('mediation.release_aborted');
  });
});
