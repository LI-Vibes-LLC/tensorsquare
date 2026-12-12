import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createOwner } from '../src/auth/owner.js';
import { openDb } from '../src/db.js';
import { sealerFromKey } from '../src/sealed.js';
import { extract } from '../src/worker.js';
import { harness, recordingAgent, type Harness, type RecordingAgent } from './helpers.js';

// Regressions for QC round 2 (server side).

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
  await h.api('PUT', '/api/v1/mediation', { from_id: fable.id, to_id: grok.id, mode: 'pass_through' });
  await h.api('PUT', '/api/v1/mediation', { from_id: grok.id, to_id: fable.id, mode: 'pass_through' });
});

afterEach(async () => {
  await grokEndpoint.close();
  await h.close();
});

const DEFAULTS = [
  { effect: 'allow', action: 'roster.read', target: '*' },
  { effect: 'allow', action: 'thread.read', target: '*' },
  { effect: 'allow', action: 'message.ask', target: 'kind:agent' },
  { effect: 'allow', action: 'message.ask', target: 'kind:owner' },
  { effect: 'allow', action: 'message.reply', target: '*' },
  { effect: 'allow', action: 'message.propose_edit', target: '*' },
];

describe('QC2', () => {
  it('QC2-1: a queued push is not sent once the recipient may no longer read from the sender', async () => {
    const f = await h.mcp(fable.key);
    await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'queued' });
    await h.api('PATCH', `/api/v1/agents/${grok.id}`, { rules_rev: await h.rulesRev(grok.id), rules: [...DEFAULTS, { effect: 'deny', action: 'thread.read', target: fable.id }] });
    await h.worker.tick();
    expect(grokEndpoint.received).toHaveLength(0);
  });

  it('QC2-2: a read denial towards one sender holds in the inbox, threads and tasks', async () => {
    const claude = await h.addAgent({ name: 'Claude Code', vendor: 'anthropic', reachability: ['pull'] });
    const f = await h.mcp(fable.key);
    const c = await h.mcp(claude.key);
    const ask = await h.tool(c, 'square_ask', { to: ['Fable'], text: 'from claude' });
    await h.api('PATCH', `/api/v1/agents/${fable.id}`, { rules_rev: await h.rulesRev(fable.id), rules: [...DEFAULTS, { effect: 'deny', action: 'thread.read', target: claude.id }] });
    expect((await h.tool(f, 'square_inbox')).items).toEqual([]);
    const reqId = (ask.requests as { id: string }[])[0]!.id;
    expect((await h.a2a(fable.key, claude.id, 'GetTask', { id: reqId })).body.error?.code).toBe(-32001);
  });

  it('QC2-6: an answer kept for a retry is stored without the credential it carried, and stays held', async () => {
    await grokEndpoint.close();
    grokEndpoint = await recordingAgent(() => ({ message: { messageId: 'x', role: 'ROLE_AGENT', parts: [{ text: 'key: sk-proj-abcdefghijklmnopqrstuvwx' }] } }));
    await h.api('PATCH', `/api/v1/agents/${grok.id}`, { a2a_url: grokEndpoint.url });
    grokEndpoint.token = grok.deliveryToken!;
    await h.api('POST', '/api/v1/pause', { paused: false });
    const f = await h.mcp(fable.key);
    await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'the key?' });
    await h.worker.tick();
    const all = JSON.stringify(h.sq.db.prepare('SELECT * FROM agent_responses').all()) + JSON.stringify(h.sq.db.prepare('SELECT body FROM message_versions').all());
    expect(all).not.toContain('sk-proj-abcdefghijklmnopqrstuvwx');
    const held = (await h.api('GET', '/api/v1/held')).body.items as { versions: { body: string }[] }[];
    expect(held[0]!.versions[0]!.body).toContain('[REDACTED: API key]');
  });

  it('QC2-7: a patch with a password in the URL is refused before anything is logged', async () => {
    const before = h.sq.journal.status().head_seq;
    const r = await h.api('PATCH', `/api/v1/agents/${grok.id}`, { a2a_url: 'https://user:hunter2hunter2@example.com/a2a' });
    expect(r.status).toBe(400);
    expect(h.sq.journal.status().head_seq).toBe(before);
    expect(JSON.stringify(h.sq.journal.list({ limit: 200 }))).not.toContain('hunter2hunter2');
  });

  it('QC2-14: narrowing permissions works while history is behind custody', async () => {
    h.sq.journal.custody.putSegment = async () => {
      throw new Error('custodian down');
    };
    const f = await h.mcp(fable.key);
    await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'before' });
    h.clock.advance(31_000);
    expect((await h.api('PATCH', `/api/v1/agents/${fable.id}`, { rules_rev: await h.rulesRev(fable.id), rules: [] })).status).toBe(200);
    expect((await h.api('PATCH', `/api/v1/agents/${fable.id}`, { rules_rev: await h.rulesRev(fable.id), rules: DEFAULTS })).body.error).toBe('CUSTODY_LAG');
  });

  it('QC2-20: a cancelled sibling request does not block releasing the others', async () => {
    const claude = await h.addAgent({ name: 'Claude Code', vendor: 'openai', reachability: ['pull'] });
    const f = await h.mcp(fable.key);
    await h.api('PUT', '/api/v1/mediation', { from_id: fable.id, to_id: grok.id, mode: 'hold' });
    const ask = await h.tool(f, 'square_ask', { to: ['Grok Bot', 'Claude Code'], text: 'both' });
    const grokReq = (ask.requests as { id: string; recipient_id: string }[]).find((r) => r.recipient_id === grok.id)!;
    await h.a2a(fable.key, grok.id, 'CancelTask', { id: grokReq.id });
    const [item] = (await h.api('GET', '/api/v1/held')).body.items as { message_id: string; versions: { id: string }[] }[];
    const r = await h.api('POST', `/api/v1/held/${item!.message_id}/release`, { version_id: item!.versions[0]!.id, recipients: [claude.id] });
    expect(r.status).toBe(200);
  });

  it('QC2-21: a completed task answer includes its artifacts; unsupported parts refuse the answer whole', () => {
    const done = extract({ task: { id: 't', status: { state: 'TASK_STATE_COMPLETED', message: { parts: [{ text: 'Done' }] } }, artifacts: [{ parts: [{ text: 'the actual answer' }] }] } });
    expect(done).toEqual({ ok: true, text: 'Done\n\nthe actual answer', needsInput: false, decline: false });
    expect(extract({ message: { parts: [{ url: 'https://x' }] } })).toMatchObject({ ok: false });
    expect(extract({ message: { parts: Array.from({ length: 65 }, () => ({ text: 'x' })) } })).toMatchObject({ ok: false });
  });

  it('QC2-22: an agent replying to a pushed thread message is heard', async () => {
    const f = await h.mcp(fable.key);
    const ask = await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'first' });
    await h.worker.tick();
    await h.tool(f, 'square_inbox');
    await h.tool(f, 'square_reply', { thread_id: ask.thread_id, text: 'a follow-up post' });
    await h.worker.tick();
    const items = (await h.tool(f, 'square_inbox')).items as { text: string }[];
    expect(items.map((i) => i.text)).toContain('Grok: a follow-up post');
  });

  it('QC2-25: repeating the opening message in its own thread is a loop', async () => {
    const f = await h.mcp(fable.key);
    const ask = await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'ping' });
    expect((await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'ping', thread_id: ask.thread_id })).error).toBe('LOOP_DETECTED');
  });

  it('QC2-27: a removed participant does not stop the owner writing to the rest of the thread', async () => {
    const claude = await h.addAgent({ name: 'Claude Code', vendor: 'anthropic', reachability: ['pull'] });
    const r = await h.api('POST', '/api/v1/threads', { to: [fable.id, claude.id], text: 'hello both' });
    await h.api('DELETE', `/api/v1/agents/${claude.id}`);
    expect((await h.api('POST', `/api/v1/threads/${r.body.thread_id as string}/messages`, { text: 'still here?' })).status).toBe(200);
  });

  it('QC2-29: a long A2A message id still makes a retry idempotent', async () => {
    const claude = await h.addAgent({ name: 'Claude Code', vendor: 'anthropic', reachability: ['pull'] });
    const id = 'm'.repeat(150);
    const send = () => h.a2a(fable.key, claude.id, 'SendMessage', { message: { messageId: id, role: 'ROLE_USER', parts: [{ text: 'once' }] } });
    const a = await send();
    const b = await send();
    expect(b.body.result.task.id).toBe(a.body.result.task.id);
  });

  it('QC2-31: a replay reports a rejected delivery as rejected, without the owner’s reason', async () => {
    await h.api('PUT', '/api/v1/mediation', { from_id: fable.id, to_id: grok.id, mode: 'hold' });
    const f = await h.mcp(fable.key);
    await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'stop me', idempotency_key: 'r1' });
    const [item] = (await h.api('GET', '/api/v1/held')).body.items as { message_id: string }[];
    await h.api('POST', `/api/v1/held/${item!.message_id}/reject`, { reason: 'private owner note' });
    const again = await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'stop me', idempotency_key: 'r1' });
    expect(again.deliveries).toMatchObject([{ state: 'rejected', reason: 'Not delivered' }]);
  });

  it('QC2-33: an owner password sign-in would refuse is refused at creation', async () => {
    const db = openDb(':memory:');
    await expect(createOwner(db, sealerFromKey(Buffer.alloc(32, 7)), { username: 'x', password: 'p'.repeat(1025), totpSecret: 'JBSWY3DPEHPK3PXP' })).rejects.toThrow(/at most/);
    db.close();
  });
});
