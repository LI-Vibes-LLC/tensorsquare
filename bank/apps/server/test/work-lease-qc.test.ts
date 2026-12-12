import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, type McpServer } from '@modelcontextprotocol/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { importMemories, startImport, IMPORT_TASK } from '../src/imports.js';
import { createMcpFactory } from '../src/mcp/server.js';
import { clearPriceCache, modelPrices, openRouterRun, saveKey, saveSettings } from '../src/openrouter.js';
import { validateLessons } from '../src/lessons.js';
import { createAdminApp } from '../src/admin/app.js';
import { createOwner } from '../src/auth/owner.js';
import { base32Decode, currentStep, hotp, newTotpSecret } from '../src/auth/totp.js';
import type { AddressInfo } from 'node:net';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal, getPrincipal, removePrincipal, setPrincipalStatus, type Principal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { createWorkItem, HELD_FOR_OWNER, holdWork, nextWork, returnWork, submitResult, WORK_LEASE } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

// The lease's QC rounds b1 and b1-rc. The lease is kept simple: held 30 minutes from the handout, renewed by fetching
// it again (by id or task), a late result accepted once, holds ended when the holder is disabled or removed.

const T0 = Date.parse('2026-11-21T12:00:00.000Z');
afterEach(() => vi.useRealTimers());
const at = (ms: number) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(ms);
};
const iso = (ms: number) => new Date(ms).toISOString();
const ids = (b: { items: { work_id: string }[] }) => b.items.map((i) => i.work_id);

function setup() {
  const deps = makeDeps();
  const { db } = deps;
  const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
  const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch plan', source: 'manual', bodyMd: 'Launch notes for the spring.', originKind: 'owner', reviewState: 'confirmed' });
  const a = createPrincipal(db, { kind: 'chatgpt', name: 'Worker A' });
  const b = createPrincipal(db, { kind: 'assistant', name: 'Worker B' });
  return { deps, db, pb, rec, a, b };
}
type Db = ReturnType<typeof makeDeps>['db'];
const leaseOf = (db: Db, w: string) => db.prepare('SELECT lease_by, lease_until FROM work_items WHERE id = ?').get(w) as { lease_by: string | null; lease_until: string | null };

/** tensorbank_next_work over MCP, as a connection with these scopes. */
async function nextOverMcp(deps: ReturnType<typeof makeDeps>, p: Principal, scopes: string[], args: Record<string, unknown>) {
  const server = (await createMcpFactory(deps)({ authInfo: { token: 't', clientId: 'c', scopes, extra: { principalId: p.id } } } as never)) as McpServer;
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(ct);
  const out = await client.callTool({ name: 'tensorbank_next_work', arguments: args });
  await client.close();
  return out.structuredContent as { task: string; items: { work_id: string }[]; lease_expires_at?: string };
}

function openRunFor(db: Db, principalId: string, cap: number): void {
  db.prepare("INSERT INTO schedules (id, kind, name, rule, principal_id, created_at, updated_at) VALUES ('s1', 'work', 'Morning work', '{}', ?, ?, ?)").run(principalId, iso(T0), iso(T0));
  db.prepare("INSERT INTO schedule_runs (id, schedule_id, due_at, at, state, principal_id, items_cap) VALUES ('r1', 's1', ?, ?, 'delivered', ?, ?)").run(iso(T0), iso(T0), principalId, cap);
}
const runOf = (db: Db) => db.prepare("SELECT state, items_handed FROM schedule_runs WHERE id = 'r1'").get() as { state: string; items_handed: number };

describe('the lease, kept simple', () => {
  it('held 30 minutes from the handout; fetching it again renews it; a submission renews nothing else', () => {
    at(T0);
    const { db, rec, a, b } = setup();
    const pb = { ...loadPlaybook(PLAYBOOKS_DIR, 'summarize'), maxItems: 2 };
    const w1 = createWorkItem(db, 'summarize', [rec]);
    at(T0 + 1);
    const w2 = createWorkItem(db, 'summarize', [rec]);
    expect(ids(nextWork(db, pb, 2, { principal: a }))).toEqual([w1, w2]);
    at(T0 + 25 * 60_000);
    expect(submitResult(db, pb, a, { work_id: w1, playbook_version: pb.version, model: 'm', title: 'Launch', summary_md: `What it says. [${rec}]` }).status).toBe('accepted');
    expect(leaseOf(db, w2).lease_until).toBe(iso(T0 + 1 + WORK_LEASE.ms));
    expect(nextWork(db, pb, 1, { principal: a, workId: w2 }).lease_expires_at).toBe(iso(T0 + 25 * 60_000 + WORK_LEASE.ms));
    at(T0 + 31 * 60_000);
    expect(ids(nextWork(db, pb, 2, { principal: b }))).toEqual([]);
  });
});

describe('round b1 fixes', () => {
  beforeEach(() => clearPriceCache());

  it('QC-b1-2: a connection without work:write sees work but never takes or renews a hold', async () => {
    at(T0);
    const { deps, db, rec, a, b } = setup();
    const w = createWorkItem(db, 'summarize', [rec]);
    const seen = await nextOverMcp(deps, a, ['work:read'], { task: 'summarize', max_items: 1 });
    expect(ids(seen)).toEqual([w]);
    expect(seen.lease_expires_at).toBeUndefined();
    expect(leaseOf(db, w).lease_by).toBeNull();
    expect(ids(await nextOverMcp(deps, b, ['work:read', 'work:write'], { task: 'summarize', max_items: 1 }))).toEqual([w]);
    expect(leaseOf(db, w).lease_by).toBe(b.id);
    expect(ids(await nextOverMcp(deps, a, ['work:read'], { task: 'summarize', max_items: 1 }))).toEqual([]);
    expect(leaseOf(db, w).lease_by).toBe(b.id);
  });

  it('QC-b1-rc-1: a read-only preview uses none of a scheduled run\'s allowance and starts nothing', async () => {
    at(T0);
    const { deps, db, rec, a } = setup();
    const w = createWorkItem(db, 'summarize', [rec]);
    openRunFor(db, a.id, 1);
    expect(ids(await nextOverMcp(deps, a, ['work:read'], { task: 'summarize', max_items: 1 }))).toEqual([w]);
    expect(runOf(db)).toEqual({ state: 'delivered', items_handed: 0 });
    expect(ids(nextWork(db, loadPlaybook(PLAYBOOKS_DIR, 'summarize'), 1, { principal: getPrincipal(db, a.id)! }))).toEqual([w]);
    expect(runOf(db)).toEqual({ state: 'started', items_handed: 1 });
  });

  it('design revert (a): the import write path takes no lease action of its own (QC-b1-5 accepted risk)', () => {
    at(T0);
    const { db, a } = setup();
    const other = createPrincipal(db, { kind: 'chatgpt', name: 'Worker C' });
    const workId = startImport(db, { project: null, guidance: null });
    expect(ids(nextWork(db, loadPlaybook(PLAYBOOKS_DIR, IMPORT_TASK), 1, { principal: a }))).toEqual([workId]);
    at(T0 + 60_000);
    expect(importMemories(db, getPrincipal(db, other.id)!, { work_id: workId, entries: [{ title: 'Budget', content_md: 'The budget is 40k.' }] }).status).toBe('ok');
    expect(leaseOf(db, workId)).toEqual({ lease_by: a.id, lease_until: iso(T0 + WORK_LEASE.ms) });
  });

  it('QC-b1-8, QC-b1-rc-9: taking an item ends its set-aside, lapsed or not, so returning it cannot end the new hold', () => {
    for (const how of ['by id, still set aside', 'by task, after it lapsed'] as const) {
      at(T0);
      const { db, pb, rec, a, b } = setup();
      const c = createPrincipal(db, { kind: 'assistant', name: 'Worker C' });
      const w = createWorkItem(db, 'summarize', [rec]);
      nextWork(db, pb, 1, { principal: a });
      expect(holdWork(db, a, w, 'The source is cut short.', T0)).toMatchObject({ status: 'held' });
      if (how === 'by id, still set aside') expect(ids(nextWork(db, pb, 1, { principal: b, workId: w })), how).toEqual([w]);
      else {
        at(T0 + 25 * 3600_000);
        expect(ids(nextWork(db, pb, 1, { principal: b })), how).toEqual([w]);
      }
      expect(returnWork(db, w), how).toBe(false);
      expect(leaseOf(db, w).lease_by, how).toBe(b.id);
      expect(ids(nextWork(db, pb, 1, { principal: c })), how).toEqual([]);
      expect(db.prepare('SELECT hold_reason, hold_count FROM work_items WHERE id = ?').get(w), how).toEqual({ hold_reason: 'The source is cut short.', hold_count: 1 });
    }
  });

  it('QC-b1-10: an actual disable or removal ends the holder\'s holds, and re-enabling never revives one; saving the same status changes nothing', () => {
    for (const how of ['disable', 'remove', 'same status'] as const) {
      at(T0);
      const { db, pb, rec, a, b } = setup();
      const w = createWorkItem(db, 'summarize', [rec]);
      nextWork(db, pb, 1, { principal: a });
      if (how === 'disable') {
        setPrincipalStatus(db, a.id, 'disabled');
        setPrincipalStatus(db, a.id, 'active');
      } else if (how === 'remove') removePrincipal(db, a.id);
      else setPrincipalStatus(db, a.id, 'active');
      if (how === 'same status') {
        expect(leaseOf(db, w).lease_by, how).toBe(a.id);
        expect(ids(nextWork(db, pb, 1, { principal: b })), how).toEqual([]);
      } else {
        expect(leaseOf(db, w).lease_by, how).toBeNull();
        expect(ids(nextWork(db, pb, 1, { principal: b })), how).toEqual([w]);
      }
    }
  });

  it('QC-b1-rc-3: a routine may leave memory imports out of "auto"; foreground "auto" is unchanged', async () => {
    at(T0);
    const { deps, db, rec, a } = setup();
    const imp = startImport(db, { project: null, guidance: null });
    const w = createWorkItem(db, 'summarize', [rec]);
    const scheduled = await nextOverMcp(deps, a, ['work:read', 'work:write'], { task: 'auto', exclude_tasks: [IMPORT_TASK] });
    expect(scheduled.task).toBe('summarize');
    expect(ids(scheduled)).toEqual([w]);
    expect(leaseOf(db, imp).lease_by).toBeNull();
    const foreground = await nextOverMcp(deps, a, ['work:read', 'work:write'], { task: 'auto' });
    expect(foreground.task).toBe(IMPORT_TASK);
  });
});

describe('round b1 fixes: the OpenRouter worker', () => {
  beforeEach(() => clearPriceCache());
  const MODEL = 'acme/writer-1';
  function orSetup(reply: (call: number) => Response) {
    const { db, rec, b } = setup();
    const sealKey = randomBytes(32);
    saveKey(db, sealKey, `sk-or-v1-${'a1b2c3d4'.repeat(8)}`);
    const w = createWorkItem(db, 'summarize', [rec]);
    saveSettings(db, { enabled: true, default_model: MODEL, monthly_cap_usd: 1, task_models: {} }, ['summarize']);
    let n = 0;
    const impl = (async (input: string | URL | Request) => {
      if (String(input).endsWith('/models')) return Response.json({ data: [{ id: MODEL, name: 'Writer', pricing: { prompt: '0.000001', completion: '0.000002' }, context_length: 100000 }] });
      return reply(n++);
    }) as typeof fetch;
    return { db, sealKey, w, b, impl };
  }
  const takenBy = (db: Db, b: Principal) => ids(nextWork(db, loadPlaybook(PLAYBOOKS_DIR, 'summarize'), 1, { principal: getPrincipal(db, b.id)! }));

  it('QC-b1-14: a reply that is not JSON never puts its text in the call history', async () => {
    const { db, sealKey, impl } = orSetup(() => new Response('merger closes Friday', { status: 200, headers: { 'content-type': 'application/json' } }));
    await openRouterRun(db, { sealKey: () => sealKey, playbooksDir: PLAYBOOKS_DIR, fetchImpl: impl, force: true });
    const stored = JSON.stringify([db.prepare('SELECT * FROM openrouter_calls').all(), db.prepare('SELECT * FROM openrouter').all()]);
    expect(stored).not.toContain('merger');
    expect(stored).toMatch(/not JSON/);
  });

  it('QC-b1-rc-16: a model list that is not JSON gives a fixed error', async () => {
    const impl = (async () => new Response('gateway says hello', { status: 200 })) as typeof fetch;
    await expect(modelPrices(impl)).rejects.toThrow(/^OpenRouter's model list is not JSON\.$/);
  });
});

describe('B1 final design (b1-qc3)', () => {
  beforeEach(() => clearPriceCache());
  const MODEL = 'acme/writer-1';
  const catalog = () => Response.json({ data: [{ id: MODEL, name: 'Writer', pricing: { prompt: '0.000001', completion: '0.000002' }, context_length: 100000 }] });
  function orSetup(reply: () => Response, cap = 1) {
    const { db, rec, b } = setup();
    const sealKey = randomBytes(32);
    const p = saveKey(db, sealKey, `sk-or-v1-${'a1b2c3d4'.repeat(8)}`);
    const w = createWorkItem(db, 'summarize', [rec]);
    saveSettings(db, { enabled: true, default_model: MODEL, monthly_cap_usd: cap, task_models: {} }, ['summarize']);
    const impl = (async (input: string | URL | Request) => (String(input).endsWith('/models') ? catalog() : reply())) as typeof fetch;
    return { db, sealKey, w, b, p, impl };
  }
  const run = (db: Db, sealKey: Buffer, impl: typeof fetch) => openRouterRun(db, { sealKey: () => sealKey, playbooksDir: PLAYBOOKS_DIR, fetchImpl: impl, force: true });

  it('design-2, rc2-17: an item held for the owner is never handed out by id; the owner can return it', () => {
    at(T0);
    const { db, pb, rec, a, b } = setup();
    const w = createWorkItem(db, 'summarize', [rec]);
    db.prepare('UPDATE work_items SET held_until = ?, hold_count = 3, held_by = ? WHERE id = ?').run(HELD_FOR_OWNER, a.id, w);
    expect(ids(nextWork(db, pb, 1, { principal: b, workId: w }))).toEqual([]);
    expect(leaseOf(db, w).lease_by).toBeNull();
    expect(returnWork(db, w)).toBe(true);
    expect(ids(nextWork(db, pb, 1, { principal: b }))).toEqual([w]);
  });

  it('rc2-5: with "auto" and a work id, an excluded task is not handed out', async () => {
    at(T0);
    const { deps, db, a } = setup();
    const imp = startImport(db, { project: null, guidance: null });
    const out = await nextOverMcp(deps, a, ['work:read', 'work:write'], { task: 'auto', work_id: imp, exclude_tasks: [IMPORT_TASK] });
    expect(ids(out)).toEqual([]);
    expect(leaseOf(db, imp).lease_by).toBeNull();
  });

  it('rc2-9: the tool says a fetch with work:write holds the items (hints unchanged)', async () => {
    const { deps, a } = setup();
    const server = (await createMcpFactory(deps)({ authInfo: { token: 't', clientId: 'c', scopes: ['work:read', 'work:write'], extra: { principalId: a.id } } } as never)) as McpServer;
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(ct);
    const tool = (await client.listTools()).tools.find((t) => t.name === 'tensorbank_next_work')!;
    await client.close();
    expect(tool.description).toMatch(/held for you for 30 minutes/);
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true });
  });

  it('rc2-11: a lesson naming an unknown bot is refused without saying the name back', () => {
    const { db } = setup();
    const out = validateLessons(db, '- fact · agent The merger closes on Friday: something. [rec_00000000000000000000000000]', ['rec_00000000000000000000000000']);
    expect(out.errors.join(' ')).toMatch(/no active bot/);
    expect(out.errors.join(' ')).not.toContain('merger');
  });

  it('design-6, rc2-13: disabling revokes the connection\'s tokens and unused codes with the status, in one step', () => {
    const { db, a } = setup();
    db.prepare("INSERT INTO oauth_clients (client_id, registration, client_name, redirect_uris, token_endpoint_auth_method, metadata, created_at) VALUES ('cl', 'dcr', 'App', '[]', 'none', '{}', 'x')").run();
    db.prepare("INSERT INTO oauth_tokens (token_hash, kind, client_id, principal_id, scopes, resource, family_id, expires_at, created_at) VALUES ('th', 'access', 'cl', ?, 'work:read', 'r', 'f', 9999999999, 1)").run(a.id);
    db.prepare("INSERT INTO oauth_codes (code_hash, client_id, principal_id, redirect_uri, code_challenge, scopes, resource, family_id, expires_at) VALUES ('ch', 'cl', ?, 'u', 'c', 's', 'r', 'f', 9999999999)").run(a.id);
    const out = { revoked: -1 };
    expect(setPrincipalStatus(db, a.id, 'disabled', out)).toBe(true);
    expect(out.revoked).toBe(1);
    expect(db.prepare("SELECT revoked_at IS NOT NULL AS r FROM oauth_tokens WHERE token_hash = 'th'").get()).toEqual({ r: 1 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM oauth_codes WHERE code_hash = 'ch'").get()).toEqual({ n: 0 });
  });

});

describe('B1 verification fixes (b1-qc4)', () => {
  beforeEach(() => clearPriceCache());
  const MODEL = 'acme/writer-1';

  it('the built-in OpenRouter worker takes no hold, and leaves items another connection holds', async () => {
    const { db, rec, a, b } = setup();
    const sealKey = randomBytes(32);
    saveKey(db, sealKey, `sk-or-v1-${'a1b2c3d4'.repeat(8)}`);
    saveSettings(db, { enabled: true, default_model: MODEL, monthly_cap_usd: 1, task_models: {} }, ['summarize']);
    const held = createWorkItem(db, 'summarize', [rec]);
    expect(ids(nextWork(db, loadPlaybook(PLAYBOOKS_DIR, 'summarize'), 1, { principal: getPrincipal(db, a.id)! }))).toEqual([held]);
    const free = createWorkItem(db, 'summarize', [rec]);
    const sent: string[] = [];
    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith('/models')) return Response.json({ data: [{ id: MODEL, name: 'Writer', pricing: { prompt: '0.000001', completion: '0.000002' }, context_length: 100000 }] });
      sent.push(String(init?.body));
      return Response.json({ choices: [{ message: { content: '{}' } }], usage: { cost: 0.001, prompt_tokens: 10, completion_tokens: 1 } });
    }) as typeof fetch;
    await openRouterRun(db, { sealKey: () => sealKey, playbooksDir: PLAYBOOKS_DIR, fetchImpl: impl, force: true });
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((body) => body.includes(free) && !body.includes(held))).toBe(true);
    expect(leaseOf(db, free)).toEqual({ lease_by: null, lease_until: null });
    expect(leaseOf(db, held).lease_by).toBe(a.id);
    expect(ids(nextWork(db, loadPlaybook(PLAYBOOKS_DIR, 'summarize'), 1, { principal: getPrincipal(db, b.id)! }))).toEqual([free]);
  });

  it('verify-12: a worker cannot set aside an item held for the owner', () => {
    at(T0);
    const { db, rec, a, b } = setup();
    const w = createWorkItem(db, 'summarize', [rec]);
    db.prepare("UPDATE work_items SET held_until = ?, hold_count = 3, held_by = ?, hold_reason = 'The first reason.' WHERE id = ?").run(HELD_FOR_OWNER, a.id, w);
    expect(holdWork(db, b, w, 'A later reason.', T0)).toMatchObject({ status: 'rejected' });
    expect(db.prepare('SELECT hold_reason, hold_count, held_by FROM work_items WHERE id = ?').get(w)).toEqual({ hold_reason: 'The first reason.', hold_count: 3, held_by: a.id });
  });

  it('verify-6: removing a connection reports the sign-ins its own transaction revoked', () => {
    const { db, a } = setup();
    db.prepare("INSERT INTO oauth_clients (client_id, registration, client_name, redirect_uris, token_endpoint_auth_method, metadata, created_at) VALUES ('cl', 'dcr', 'App', '[]', 'none', '{}', 'x')").run();
    for (const h of ['t1', 't2']) db.prepare("INSERT INTO oauth_tokens (token_hash, kind, client_id, principal_id, scopes, resource, family_id, expires_at, created_at) VALUES (?, 'access', 'cl', ?, 'work:read', 'r', 'f', 9999999999, 1)").run(h, a.id);
    const out = { revoked: 0 };
    expect(removePrincipal(db, a.id, out)).toBe(true);
    expect(out.revoked).toBe(2);
  });
});

describe('B1 closing fixes (b1-close)', () => {
  it('final-4: removing a bot from Agents audits the sign-ins it revoked', async () => {
    const deps = makeDeps();
    const { db } = deps;
    const secret = newTotpSecret();
    await createOwner(db, { username: 'owner', password: 'correct horse battery staple 1', totpSecret: secret });
    const bot = createPrincipal(db, { kind: 'agent', name: 'Fenna' });
    db.prepare("INSERT INTO oauth_clients (client_id, registration, client_name, redirect_uris, token_endpoint_auth_method, metadata, created_at) VALUES ('cl', 'dcr', 'App', '[]', 'none', '{}', 'x')").run();
    db.prepare("INSERT INTO oauth_tokens (token_hash, kind, client_id, principal_id, scopes, resource, family_id, expires_at, created_at) VALUES ('tb', 'access', 'cl', ?, 'memory:read', 'r', 'f', 9999999999, 1)").run(bot.id);
    const server = createAdminApp(deps).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const login = await fetch(`${base}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'correct horse battery staple 1', code: hotp(base32Decode(secret), currentStep()) }) });
      const token = ((await login.json()) as { token: string }).token;
      const del = await fetch(`${base}/api/agents/${bot.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } });
      expect(del.status).toBe(200);
      const row = db.prepare("SELECT detail FROM audit_log WHERE action = 'agent.remove' AND target = ?").get(bot.id) as { detail: string };
      expect(JSON.parse(row.detail)).toMatchObject({ revoked: 1 });
    } finally {
      server.close();
    }
  });
});
