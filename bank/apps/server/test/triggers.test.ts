import { createHmac, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { request as httpsRequest } from 'node:https';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { closeHandoff, createHandoff } from '../src/handoffs.js';
import { createPrincipal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { saveRoute } from '../src/routing.js';
import { allowTailnetHosts, checkOutboundUrl, isTailnetAddress, type Lookup, posterFromFetch, safeGet, safePost } from '../src/safefetch.js';
import { checkTriggers, createTrigger, listTriggers, TriggerError, updateTrigger } from '../src/triggers.js';
import { retryWakes } from '../src/wake.js';
import { createWorkItem } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const URL_WITH_TOKEN = 'https://t3.example.net/hooks/scheduled/abcdef0123456789';

function fakeHook() {
  const calls: { url: string; body: string; headers: Record<string, string> }[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), body: String(init?.body), headers: init?.headers as Record<string, string> });
    return new Response('ok', { status: 202 });
  }) as typeof fetch;
  return { impl, calls };
}

describe('work triggers', () => {
  it('calls the webhook when its connection has work, signed, at most once per cooldown', async () => {
    const { db } = makeDeps();
    const key = randomBytes(32);
    const claude = createPrincipal(db, { kind: 'assistant', name: 'Claude Code' });
    const t = createTrigger(db, key, { name: 'T3', url: URL_WITH_TOKEN, secret: 'a-signing-secret-of-length', principal_id: claude.id, cooldown_minutes: 30 });
    expect(JSON.stringify(db.prepare('SELECT * FROM work_triggers').all())).not.toContain('abcdef0123456789');
    expect(listTriggers(db)[0]).toMatchObject({ name: 'T3', signed: true, connection: 'Claude Code' });
    expect(JSON.stringify(listTriggers(db))).not.toContain('t3.example.net');
    expect(JSON.stringify(db.prepare('SELECT * FROM work_triggers').all())).not.toContain('t3.example.net');
    const hook = fakeHook();
    const opts = { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR, fetchImpl: hook.impl };
    expect(await checkTriggers(db, opts)).toBe(0); // nothing waiting
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Plan notes for the launch.', originKind: 'owner', reviewState: 'confirmed' });
    createWorkItem(db, 'summarize', [rec]);
    expect(await checkTriggers(db, opts)).toBe(1);
    const c = hook.calls[0]!;
    expect(c.url).toBe(URL_WITH_TOKEN);
    expect(JSON.parse(c.body)).toMatchObject({ event: 'tensorbank.work_pending', connection: 'Claude Code', pending: 1, by_task: { summarize: 1 } });
    expect(c.body).not.toContain('Plan notes');
    expect(c.headers['x-hub-signature-256']).toBe(`sha256=${createHmac('sha256', 'a-signing-secret-of-length').update(c.body).digest('hex')}`);
    expect(await checkTriggers(db, opts)).toBe(0); // cooldown
    expect(await checkTriggers(db, { ...opts, nowMs: Date.now() + 31 * 60_000 })).toBe(1);
    expect(t.id).toMatch(/^trg_/);
  });

  it('counts routing: a connection second in line is not woken before the fallback', async () => {
    const { db } = makeDeps();
    const key = randomBytes(32);
    const a = createPrincipal(db, { kind: 'assistant', name: 'OpenRouter' });
    const b = createPrincipal(db, { kind: 'assistant', name: 'Claude Code' });
    createTrigger(db, key, { name: 'T3', url: URL_WITH_TOKEN, principal_id: b.id });
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Plan notes for the launch.', originKind: 'owner', reviewState: 'confirmed' });
    const w = createWorkItem(db, 'summarize', [rec]);
    saveRoute(db, 'summarize', [a.id, b.id], 60, () => true);
    const hook = fakeHook();
    expect(await checkTriggers(db, { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR, fetchImpl: hook.impl })).toBe(0);
    db.prepare('UPDATE work_items SET created_at = ? WHERE id = ?').run(new Date(Date.now() - 61 * 60_000).toISOString(), w);
    expect(await checkTriggers(db, { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR, fetchImpl: hook.impl })).toBe(1);
  });

  it('refuses plain http, credentials in the URL and bots', () => {
    const { db } = makeDeps();
    const key = randomBytes(32);
    const p = createPrincipal(db, { kind: 'assistant', name: 'Codex' });
    const bot = createPrincipal(db, { kind: 'agent', name: 'Juno' });
    expect(() => createTrigger(db, key, { name: 'x', url: 'http://t3.example.net/h', principal_id: p.id })).toThrow(TriggerError);
    expect(() => createTrigger(db, key, { name: 'x', url: 'https://u:p@t3.example.net/h', principal_id: p.id })).toThrow(/password/);
    expect(() => createTrigger(db, key, { name: 'x', url: URL_WITH_TOKEN, principal_id: bot.id })).toThrow(/bots/);
  });
});

describe('handoff triggers and tailnet webhooks', () => {
  const TAILNET_HOOK = 'https://laptop-1.tail1234.ts.net/api/webhooks/scheduled/abcdef0123456789';

  it('wakes its connection once per handoff handed to it, with pointers only, and not for one taken meanwhile', async () => {
    const { db } = makeDeps();
    const key = randomBytes(32);
    const claude = createPrincipal(db, { kind: 'assistant', name: 'Claude Code' });
    const chatgpt = createPrincipal(db, { kind: 'assistant', name: 'ChatGPT' });
    const t = createTrigger(db, key, { name: 'T3', fires_on: 'handoffs', url: URL_WITH_TOKEN, secret: 'a-signing-secret-of-length', principal_id: claude.id });
    expect(t).toMatchObject({ fires_on: 'handoffs', cooldown_minutes: 5 });
    const hook = fakeHook();
    const opts = { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR, fetchImpl: hook.impl };
    // Work waiting doesn't wake a handoff trigger.
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Plan notes for the launch.', originKind: 'owner', reviewState: 'confirmed' });
    createWorkItem(db, 'summarize', [rec]);
    expect(await checkTriggers(db, opts)).toBe(0);
    const h = createHandoff(db, chatgpt, { to: 'Claude Code', goal: 'Fix the export button on the Sources screen.', record_ids: [rec] });
    expect(await checkTriggers(db, opts)).toBe(1);
    const body = JSON.parse(hook.calls[0]!.body) as Record<string, unknown>;
    expect(body).toMatchObject({ event: 'tensorbank.handoff_ready', connection: 'Claude Code', handoffs: [{ handoff_id: h.id, from: 'ChatGPT' }] });
    expect(hook.calls[0]!.body).not.toMatch(/export button|Plan notes/);
    expect(hook.calls[0]!.headers['x-hub-signature-256']).toBe(`sha256=${createHmac('sha256', 'a-signing-secret-of-length').update(hook.calls[0]!.body).digest('hex')}`);
    // Once: past its cooldown, the same handoff doesn't wake it again; a new one does.
    const later = Date.now() + 6 * 60_000;
    expect(await checkTriggers(db, { ...opts, nowMs: later })).toBe(0);
    const h2 = createHandoff(db, chatgpt, { to: 'Claude Code', goal: 'Then add a test for it.' });
    expect(await checkTriggers(db, { ...opts, nowMs: later })).toBe(1);
    expect((JSON.parse(hook.calls[1]!.body) as { handoffs: { handoff_id: string }[] }).handoffs.map((x) => x.handoff_id)).toEqual([h2.id]);
    // A handoff to another connection, or one closed before the check, wakes nothing.
    createHandoff(db, claude, { to: 'ChatGPT', goal: 'Review the change.' });
    const h3 = createHandoff(db, chatgpt, { to: 'Claude Code', goal: 'And the docs.' });
    closeHandoff(db, h3.id, 'owner');
    expect(await checkTriggers(db, { ...opts, nowMs: later + 6 * 60_000 })).toBe(0);
  });

  it('does not retry a handoff wake whose handoffs were all taken or closed meanwhile', async () => {
    const { db } = makeDeps();
    const key = randomBytes(32);
    const claude = createPrincipal(db, { kind: 'assistant', name: 'Claude Code' });
    const chatgpt = createPrincipal(db, { kind: 'assistant', name: 'ChatGPT' });
    createTrigger(db, key, { name: 'T3', fires_on: 'handoffs', url: URL_WITH_TOKEN, principal_id: claude.id });
    let status = 503;
    const calls: string[] = [];
    const impl = (async (_u: string | URL | Request, init?: RequestInit) => {
      calls.push(String(init?.body));
      return new Response('', { status });
    }) as typeof fetch;
    const h = createHandoff(db, chatgpt, { to: 'Claude Code', goal: 'Fix the export button.' });
    expect(await checkTriggers(db, { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR, fetchImpl: impl })).toBe(1);
    expect(db.prepare('SELECT outcome FROM wake_deliveries').all()).toEqual([{ outcome: 'retrying' }]);
    closeHandoff(db, h.id, 'owner');
    status = 202;
    expect(await retryWakes(db, { sealKey: () => key, poster: posterFromFetch(impl), nowMs: Date.now() + 2 * 60_000 })).toBe(0);
    expect(calls).toHaveLength(1);
    expect(db.prepare('SELECT outcome, error FROM wake_deliveries').get()).toEqual({ outcome: 'cancelled', error: 'Its handoffs were taken or closed meanwhile.' });
  });

  it('calls a tailnet machine only when the server lists it, and only for an owner webhook', async () => {
    const { db } = makeDeps();
    const key = randomBytes(32);
    const claude = createPrincipal(db, { kind: 'assistant', name: 'Claude Code' });
    expect(() => createTrigger(db, key, { name: 'T3', url: TAILNET_HOOK, principal_id: claude.id })).toThrow(/private or local/);
    allowTailnetHosts(['laptop-1.tail1234.ts.net']);
    try {
      const t = createTrigger(db, key, { name: 'T3', fires_on: 'handoffs', url: TAILNET_HOOK, principal_id: claude.id });
      expect(t.fires_on).toBe('handoffs');
      // Another tailnet name, or the listed one without the owner-webhook flag (an app's event subscription, a page
      // read), stays refused; so does a tailnet address written as an address.
      expect(() => createTrigger(db, key, { name: 'x', url: 'https://other.tail1234.ts.net/h', principal_id: claude.id })).toThrow(/private or local/);
      expect(() => checkOutboundUrl(TAILNET_HOOK)).toThrow(/private or local/);
      expect(() => checkOutboundUrl('https://100.64.56.78/h', { tailnet: true })).toThrow(/private or local/);
      // As it connects: the name must come back as Tailscale addresses only.
      const reached: string[] = [];
      const request = ((options: { hostname: string; lookup: (h: string, o: object, cb: (err: Error | null, a?: string) => void) => void }, cb: (res: unknown) => void) => {
        const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
        req.destroy = () => {};
        req.end = () =>
          options.lookup(options.hostname, {}, (err, address) => {
            if (err) return void req.emit('error', err);
            reached.push(address!);
            const res = Object.assign(new PassThrough(), { statusCode: 202, headers: {}, complete: true });
            cb(res);
            res.end();
          });
        return req;
      }) as unknown as typeof httpsRequest;
      const post = async (lookup: Lookup, tailnet = true) => safePost(TAILNET_HOOK, { headers: {}, body: '{}', lookup, request, tailnet });
      await expect(post((_h, cb) => cb(null, [{ address: '100.64.56.78', family: 4 }]))).resolves.toMatchObject({ status: 202 });
      expect(reached).toEqual(['100.64.56.78']);
      // A public address on purpose, never contacted: the check under test must see a globally routable one (QC-a1-rc2-25).
      await expect(post((_h, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]))).rejects.toThrow(/private or local/);
      await expect(post((_h, cb) => cb(null, [{ address: '100.64.56.78', family: 4 }, { address: '10.0.0.5', family: 4 }]))).rejects.toThrow(/private or local/);
      await expect(post((_h, cb) => cb(null, [{ address: '100.64.56.78', family: 4 }]), false)).rejects.toThrow(/private or local/);
      expect(isTailnetAddress('fd7a:115c:a1e0::ab:cd01')).toBe(true);
      expect(isTailnetAddress('100.128.0.1')).toBe(false);
    } finally {
      allowTailnetHosts([]);
    }
  });

  it('refuses a listed name that is not a tailnet name, or that names this server', () => {
    expect(() => loadConfig({ TB_TAILNET_WEBHOOK_HOSTS: 'example.com' })).toThrow(/tailnet name/);
    expect(() => loadConfig({ TB_ADMIN_TAILNET_HOST: 'tensorbank.tail1234.ts.net', TB_TAILNET_WEBHOOK_HOSTS: 'Tensorbank.tail1234.ts.net' })).toThrow(/this server/);
    expect(loadConfig({ TB_TAILNET_WEBHOOK_HOSTS: ' Laptop-1.Tail1234.ts.net ' }).tailnetWebhookHosts).toEqual(['laptop-1.tail1234.ts.net']);
  });
});

describe('round 404', () => {
  const setup = () => {
    const { db } = makeDeps();
    const key = randomBytes(32);
    const claude = createPrincipal(db, { kind: 'assistant', name: 'Claude Code' });
    const codex = createPrincipal(db, { kind: 'assistant', name: 'Codex' });
    const chatgpt = createPrincipal(db, { kind: 'assistant', name: 'ChatGPT' });
    return { db, key, claude, codex, chatgpt };
  };

  it('records the wake with its checkpoint: a stop before sending leaves it to be sent, not lost (QC404-1)', async () => {
    const { db, key, claude, chatgpt } = setup();
    createTrigger(db, key, { name: 'T3', fires_on: 'handoffs', url: URL_WITH_TOKEN, principal_id: claude.id });
    const h = createHandoff(db, chatgpt, { to: 'Claude Code', goal: 'Fix the export button.' });
    const hook = fakeHook();
    const failing = { sealKey: (): Buffer => { throw new Error('stopped'); }, playbooksDir: PLAYBOOKS_DIR, fetchImpl: hook.impl };
    await expect(checkTriggers(db, failing)).rejects.toThrow(/stopped/);
    expect(db.prepare('SELECT outcome FROM wake_deliveries').all()).toEqual([{ outcome: 'sending' }]);
    expect(await retryWakes(db, { sealKey: () => key, poster: posterFromFetch(hook.impl), nowMs: Date.now() + 3 * 60_000 })).toBe(1);
    expect((JSON.parse(hook.calls[0]!.body) as { handoffs: { handoff_id: string }[] }).handoffs.map((x) => x.handoff_id)).toEqual([h.id]);
  });

  it('a retry names only the handoffs still open (QC404-3)', async () => {
    const { db, key, claude, chatgpt } = setup();
    createTrigger(db, key, { name: 'T3', fires_on: 'handoffs', url: URL_WITH_TOKEN, principal_id: claude.id });
    let status = 503;
    const bodies: string[] = [];
    const impl = (async (_u: string | URL | Request, init?: RequestInit) => {
      bodies.push(String(init?.body));
      return new Response('', { status });
    }) as typeof fetch;
    const a = createHandoff(db, chatgpt, { to: 'Claude Code', goal: 'First.' });
    const b = createHandoff(db, chatgpt, { to: 'Claude Code', goal: 'Second.' });
    expect(await checkTriggers(db, { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR, fetchImpl: impl })).toBe(1);
    expect((JSON.parse(bodies[0]!) as { handoffs: unknown[] }).handoffs).toHaveLength(2);
    closeHandoff(db, a.id, 'owner');
    status = 202;
    expect(await retryWakes(db, { sealKey: () => key, poster: posterFromFetch(impl), nowMs: Date.now() + 2 * 60_000 })).toBe(1);
    expect((JSON.parse(bodies[1]!) as { handoffs: { handoff_id: string }[] }).handoffs.map((x) => x.handoff_id)).toEqual([b.id]);
  });

  it('given to another connection, a handoff trigger wakes for that one’s handoffs from the start (QC404-4)', async () => {
    const { db, key, claude, codex, chatgpt } = setup();
    const t = createTrigger(db, key, { name: 'T3', fires_on: 'handoffs', url: URL_WITH_TOKEN, principal_id: claude.id });
    const hook = fakeHook();
    const opts = { sealKey: () => key, playbooksDir: PLAYBOOKS_DIR, fetchImpl: hook.impl };
    const forCodex = createHandoff(db, chatgpt, { to: 'Codex', goal: 'Older, for Codex.' });
    createHandoff(db, chatgpt, { to: 'Claude Code', goal: 'For Claude Code.' });
    expect(await checkTriggers(db, opts)).toBe(1);
    updateTrigger(db, t.id, { principal_id: codex.id });
    expect(await checkTriggers(db, { ...opts, nowMs: Date.now() + 6 * 60_000 })).toBe(1);
    expect((JSON.parse(hook.calls[1]!.body) as { handoffs: { handoff_id: string }[] }).handoffs.map((x) => x.handoff_id)).toEqual([forCodex.id]);
  });

  it('never quotes a mistaken entry back, and refuses this server’s own addresses, whichever way they are looked up (QC404-2, CQ404-1)', async () => {
    let msg = '';
    try {
      loadConfig({ TB_TAILNET_WEBHOOK_HOSTS: 'https://laptop.tail1234.ts.net/hooks/0123456789abcdef' });
    } catch (err) {
      msg = (err as Error).message;
    }
    expect(msg).toMatch(/tailnet names/);
    expect(msg).not.toContain('0123456789abcdef');

    const hookUrl = 'https://laptop-1.tail1234.ts.net/h';
    allowTailnetHosts(['laptop-1.tail1234.ts.net']);
    try {
      const seen: unknown[] = [];
      // A stand-in https.request asking for every address, as Node does when trying them in turn.
      const request = ((options: { hostname: string; lookup: (h: string, o: object, cb: (err: Error | null, a?: unknown) => void) => void }, cb: (res: unknown) => void) => {
        const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
        req.destroy = () => {};
        req.end = () =>
          options.lookup(options.hostname, { all: true }, (err, addresses) => {
            if (err) return void req.emit('error', err);
            seen.push(addresses);
            const res = Object.assign(new PassThrough(), { statusCode: 202, headers: {}, complete: true });
            cb(res);
            res.end();
          });
        return req;
      }) as unknown as typeof httpsRequest;
      const post = async (addresses: string[], own: string[] = []) =>
        safePost(hookUrl, { headers: {}, body: '{}', request, tailnet: true, ownAddresses: own, lookup: (_h, cb) => cb(null, addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))) });
      await expect(post(['100.64.56.78', 'fd7a:115c:a1e0::ab:cd01'])).resolves.toMatchObject({ status: 202 });
      expect(seen[0]).toEqual([
        { address: '100.64.56.78', family: 4 },
        { address: 'fd7a:115c:a1e0::ab:cd01', family: 6 },
      ]);
      await expect(post(['100.64.12.34'], ['100.64.12.34'])).rejects.toThrow(/private or local/);
      await expect(post(['100.64.56.78', 'fd7a:115c:a1e0::ab:cd02'], ['FD7A:115C:A1E0::AB:CD02'])).rejects.toThrow(/private or local/);
      await expect(post(['fd7a:115c:a1e0::ab:cd01', '2001:db8::1'])).rejects.toThrow(/private or local/);
      // The page reader (safeGet) never takes the tailnet path.
      await expect((async () => safeGet(hookUrl, { request, lookup: (_h, cb) => cb(null, [{ address: '100.64.56.78', family: 4 }]) }))()).rejects.toThrow(/private or local/);
    } finally {
      allowTailnetHosts([]);
    }
  });
});
