import { createHmac, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createPrincipal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { checkTriggers, createTrigger, listTriggers, testTrigger, TriggerError } from '../src/triggers.js';
import { listDeliveries, newWake, prepareDelivery, retryWakes, sendPrepared } from '../src/wake.js';
import { createWorkItem } from '../src/work.js';
import { posterFromFetch } from '../src/safefetch.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

function receiver(statuses: number[]) {
  const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), headers: init?.headers as Record<string, string>, body: String(init?.body) });
    return new Response('', { status: statuses[Math.min(calls.length - 1, statuses.length - 1)]! });
  }) as typeof fetch;
  return { impl, calls };
}

function setup() {
  const { db } = makeDeps();
  const key = randomBytes(32);
  const worker = createPrincipal(db, { kind: 'assistant', name: 'Claude Code' });
  const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Plan notes for the launch.', originKind: 'owner', reviewState: 'confirmed' });
  createWorkItem(db, 'summarize', [rec]);
  return { db, key, worker };
}

describe('wake routes (A3)', () => {
  it('signs webhooks the Standard Webhooks way and Hermes’s Generic V2 way', async () => {
    const { db, key, worker } = setup();
    const whsec = `whsec_${randomBytes(32).toString('base64')}`;
    createTrigger(db, key, { name: 'Std', url: 'https://hooks.example.net/std', signing: 'standard', secret: whsec, principal_id: worker.id });
    createTrigger(db, key, { name: 'Hermes', url: 'https://hermes.example.net/webhooks/tb', signing: 'hermes', secret: 'a-hermes-route-secret', principal_id: worker.id });
    const hook = receiver([202]);
    expect(await checkTriggers(db, { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR, fetchImpl: hook.impl })).toBe(2);
    const std = hook.calls.find((c) => c.url.includes('/std'))!;
    const k = Buffer.from(whsec.slice(6), 'base64');
    expect(std.headers['webhook-signature']).toBe(`v1,${createHmac('sha256', k).update(`${std.headers['webhook-id']}.${std.headers['webhook-timestamp']}.${std.body}`).digest('base64')}`);
    expect(std.headers['webhook-id']).toBe(JSON.parse(std.body).wake_id);
    expect(std.headers['x-hub-signature-256']).toBeUndefined();
    const h = hook.calls.find((c) => c.url.includes('hermes'))!;
    expect(h.headers['x-webhook-signature-v2']).toBe(createHmac('sha256', 'a-hermes-route-secret').update(`${h.headers['x-webhook-timestamp']}.${h.body}`).digest('hex'));
    expect(Math.abs(Number(h.headers['x-webhook-timestamp']) - Date.now() / 1000)).toBeLessThan(10);
    // Answered 2xx: live-verified.
    expect(listTriggers(db).map((t) => t.qualification)).toEqual(['live-verified', 'live-verified']);
  });

  it('wakes a ChatGPT workspace agent: bearer token, one idempotency key over retries, a pointer only', async () => {
    const { db, key, worker } = setup();
    const token = `wa-token-${randomBytes(12).toString('hex')}`;
    const t = createTrigger(db, key, { name: 'Agent', kind: 'workspace-agent', trigger_id: 'agtch_abc123', secret: token, conversation_key: 'tensorbank-work', principal_id: worker.id });
    expect(t).toMatchObject({ kind: 'workspace-agent', qualification: 'contract-tested', conversation_key: 'tensorbank-work' });
    expect(JSON.stringify(db.prepare('SELECT * FROM work_triggers').all())).not.toContain(token);
    const hook = receiver([503, 202]);
    await checkTriggers(db, { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR, fetchImpl: hook.impl });
    await retryWakes(db, { sealKey: () => key, poster: posterFromFetch(hook.impl), nowMs: Date.now() + 61_000 });
    expect(hook.calls).toHaveLength(2);
    const [a, b] = hook.calls as [(typeof hook.calls)[0], (typeof hook.calls)[0]];
    expect(a.url).toBe('https://api.chatgpt.com/v1/workspace_agents/agtch_abc123/trigger');
    expect(a.headers.authorization).toBe(`Bearer ${token}`);
    expect(a.headers['idempotency-key']).toBe(b.headers['idempotency-key']);
    expect(a.headers['openai-beta']).toBe('workspace_agent_runs=v1');
    const body = JSON.parse(a.body) as { input: string; conversation_key: string };
    expect(body.conversation_key).toBe('tensorbank-work');
    expect(body.input).toMatch(/1 item of AI work wait for Claude Code \(summarize 1\).*tensorbank_next_work/);
    expect(a.body).not.toContain('Plan notes');
  });

  it('fires a Claude Code routine, retrying only where no session can have started', async () => {
    const { db, key, worker } = setup();
    const t = createTrigger(db, key, { name: 'Routine', kind: 'claude-routine', trigger_id: 'trig_01abc', secret: ['sk', 'ant', 'oat01', 'routine-token-xyz'].join('-'), principal_id: worker.id });
    const bad = receiver([400]);
    expect(await testTrigger(db, t.id, { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR, fetchImpl: bad.impl })).toMatchObject({ ok: false, status: 'HTTP 400' });
    const c = bad.calls[0]!;
    expect(c.url).toBe('https://api.anthropic.com/v1/claude_code/routines/trig_01abc/fire');
    expect(c.headers['anthropic-version']).toBe('2023-06-01');
    expect(JSON.parse(c.body)).toEqual({ text: expect.stringMatching(/tensorbank_next_work/) });
    // A 400 from the API is not tried again (it could start a second session if it had gone through).
    db.prepare('UPDATE work_triggers SET last_fired_at = NULL').run();
    const rejecting = receiver([400]);
    await checkTriggers(db, { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR, fetchImpl: rejecting.impl });
    expect(listDeliveries(db)[0]!.outcome).toBe('failed');
    await retryWakes(db, { sealKey: () => key, poster: posterFromFetch(rejecting.impl), nowMs: Date.now() + 61_000 });
    expect(rejecting.calls).toHaveLength(1);
  });

  it('refuses malformed triggers', () => {
    const { db, key, worker } = setup();
    const bad = (t: Parameters<typeof createTrigger>[2]) => () => createTrigger(db, key, t);
    expect(bad({ name: 'x', kind: 'workspace-agent', trigger_id: 'abc', secret: 'token-123456', principal_id: worker.id })).toThrow(/agtch_/);
    expect(bad({ name: 'x', kind: 'claude-routine', trigger_id: 'trig_../x', secret: 'token-123456', principal_id: worker.id })).toThrow(/trig_/);
    expect(bad({ name: 'x', kind: 'workspace-agent', trigger_id: 'agtch_ok', principal_id: worker.id })).toThrow(/token/);
    expect(bad({ name: 'x', url: 'https://hooks.example.net/x', signing: 'standard', secret: 'not-a-whsec-secret', principal_id: worker.id })).toThrow(/whsec_/);
    expect(bad({ name: 'x', url: 'https://hooks.example.net/x', signing: 'hermes', principal_id: worker.id })).toThrow(/needs a secret/);
    expect(bad({ name: 'x', url: 'https://192.168.1.5/x', principal_id: worker.id })).toThrow(TriggerError);
  });
});

describe('QC385', () => {
  it('QC385-2: a routine is not sent again after a 5xx or no answer (it may have started)', async () => {
    const { db, key, worker } = setup();
    createTrigger(db, key, { name: 'Routine', kind: 'claude-routine', trigger_id: 'trig_02abc', secret: ['sk', 'ant', 'oat01', 'routine-token-2'].join('-'), principal_id: worker.id });
    const down = receiver([503]);
    await checkTriggers(db, { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR, fetchImpl: down.impl });
    expect(listDeliveries(db)[0]).toMatchObject({ outcome: 'failed', error: expect.stringMatching(/may have started/) });
    await retryWakes(db, { sealKey: () => key, poster: posterFromFetch(down.impl), nowMs: Date.now() + 61_000 });
    expect(down.calls).toHaveLength(1);
    // No answer at all (a timeout): not tried again either.
    db.prepare('UPDATE work_triggers SET last_fired_at = NULL').run();
    const silent = (async () => {
      throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    }) as unknown as typeof fetch;
    await checkTriggers(db, { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR, fetchImpl: silent });
    expect(listDeliveries(db)[0]).toMatchObject({ outcome: 'failed', status: 'no answer' });
    // A workspace agent (idempotent) is tried again after a 5xx.
    const { db: db2, key: key2, worker: w2 } = setup();
    createTrigger(db2, key2, { name: 'Agent', kind: 'workspace-agent', trigger_id: 'agtch_x', secret: 'workspace-token-1', principal_id: w2.id });
    const flaky = receiver([503, 202]);
    await checkTriggers(db2, { sealKey: () => key2, playbooksDir: PLAYBOOKS_DIR, fetchImpl: flaky.impl });
    await retryWakes(db2, { sealKey: () => key2, poster: posterFromFetch(flaky.impl), nowMs: Date.now() + 61_000 });
    expect(flaky.calls).toHaveLength(2);
  });

  it('QC385-4 and 7: an attempt whose claim was renewed is not taken over by the retry loop', async () => {
    const { db, key, worker } = setup();
    const t = createTrigger(db, key, { name: 'Hook', url: 'https://hooks.example.net/slow', principal_id: worker.id });
    const wake = newWake({ principal_id: worker.id, connection: 'Claude Code', reason: 'work-pending', schedule_id: null, run_id: null, pending: 1, by_task: { summarize: 1 } });
    const target = { route: 'webhook', ref: t.id };
    // Prepared long ago (its claim run out), then sent: renewed first, so the retry loop leaves it alone.
    const p = prepareDelivery(db, wake, target, Date.now() - 10 * 60_000);
    db.prepare('UPDATE wake_deliveries SET lease_until = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), p.id);
    let release!: () => void;
    const calls: string[] = [];
    const slow = (async () => {
      calls.push('send');
      await new Promise<void>((r) => (release = r));
      return new Response('', { status: 202 });
    }) as unknown as typeof fetch;
    const sending = sendPrepared(db, p.id!, wake, target, { sealKey: () => key, poster: posterFromFetch(slow) });
    await new Promise((r) => setTimeout(r, 20));
    await retryWakes(db, { sealKey: () => key, poster: posterFromFetch(slow) });
    release();
    expect(await sending).toMatchObject({ outcome: 'delivered' });
    expect(calls).toHaveLength(1);
  });
});

describe('QC386: prepared sends', () => {
  it('QC386-4: a prepared wake is held back if AI work was paused before it was sent', async () => {
    const { db, key, worker } = setup();
    const t = createTrigger(db, key, { name: 'Hook', url: 'https://hooks.example.net/p', principal_id: worker.id });
    const wake = newWake({ principal_id: worker.id, connection: 'Claude Code', reason: 'work-pending', schedule_id: null, run_id: null, pending: 1, by_task: { summarize: 1 } });
    const target = { route: 'webhook', ref: t.id };
    const p = prepareDelivery(db, wake, target);
    db.prepare("INSERT INTO app_settings (key, value, updated_at) VALUES ('pause.ai', '1', 'x') ON CONFLICT (key) DO UPDATE SET value = '1'").run();
    const hook = receiver([202]);
    expect(await sendPrepared(db, p.id!, wake, target, { sealKey: () => key, poster: posterFromFetch(hook.impl) })).toMatchObject({ status: 'held (paused)' });
    expect(hook.calls).toHaveLength(0);
    db.prepare("DELETE FROM app_settings WHERE key = 'pause.ai'").run();
    await retryWakes(db, { sealKey: () => key, poster: posterFromFetch(hook.impl), nowMs: Date.now() + 301_000 });
    expect(hook.calls).toHaveLength(1);
    expect(listDeliveries(db).find((d) => d.outcome === 'delivered')!.attempt).toBe(1);
  });
});
