import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createAdminApp } from '../src/admin/app.js';
import { createOwner } from '../src/auth/owner.js';
import { base32Decode, currentStep, hotp, newTotpSecret } from '../src/auth/totp.js';
import { createPrincipal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { findSecrets, redactSecrets } from '../src/secrets.js';
import { makeDeps } from './helpers.js';

const PASSWORD = 'correct horse battery staple 42';
let server: Server | undefined;
afterEach(() => {
  server?.close();
  server = undefined;
});

async function start() {
  const deps = makeDeps();
  const secret = newTotpSecret();
  await createOwner(deps.db, { username: 'tom', password: PASSWORD, totpSecret: secret });
  server = createAdminApp(deps).listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const api = async (method: string, p: string, body?: unknown, token?: string) => {
    const res = await fetch(base + p, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, json: (await res.json().catch(() => null)) as Record<string, unknown> | null };
  };
  const token = (await api('POST', '/api/session', { password: PASSWORD, code: hotp(base32Decode(secret), currentStep()) })).json!.token as string;
  return { deps, api, token };
}

describe('QC387', () => {
  it('QC387-1: a bare webhook signing secret is found and redacted', () => {
    const key = `whsec_${Buffer.alloc(32, 7).toString('base64')}`;
    expect(findSecrets(`search ${key} launch`)).toContain('a webhook signing secret');
    expect(redactSecrets(`notes ${key}`).text).not.toContain(key.slice(6, 30));
  });

  it('QC387-2: a stale editor can’t undo Stop sharing (limits and bot policies)', async () => {
    const { deps, api, token } = await start();
    const { db } = deps;
    const app = createPrincipal(db, { kind: 'assistant', name: 'Codex' });
    const bot = createPrincipal(db, { kind: 'agent', name: 'Juno' });
    const r = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Plan notes.', originKind: 'owner', reviewState: 'confirmed' });
    // The editors opened: the app had no limits, the bot its default policy.
    const botView = (await api('GET', '/api/agents', undefined, token)).json as { agents: { id: string; policy: unknown; policy_rev: string }[] };
    const seen = botView.agents.find((a) => a.id === bot.id)!;
    // Stop sharing meanwhile, in Access.
    expect((await api('POST', '/api/access/stop-sharing', { principal_id: app.id, record_id: r }, token)).status).toBe(200);
    expect((await api('POST', '/api/access/stop-sharing', { principal_id: bot.id, record_id: r }, token)).status).toBe(200);
    // The stale saves are refused.
    expect((await api('PUT', `/api/connections/${app.id}/limits`, { deny: [{ field: 'tag', value: 'x' }], expected: null }, token)).status).toBe(409);
    expect((await api('PUT', `/api/agents/${bot.id}/policy`, { policy: seen.policy, expected_rev: seen.policy_rev }, token)).status).toBe(409);
    // A save from what is there now goes through.
    const limits = (db.prepare('SELECT read_limits FROM principals WHERE id = ?').get(app.id) as { read_limits: string }).read_limits;
    expect((await api('PUT', `/api/connections/${app.id}/limits`, { deny: [...(JSON.parse(limits) as unknown[]), { field: 'tag', value: 'x' }], expected: limits }, token)).status).toBe(200);
  });
});
