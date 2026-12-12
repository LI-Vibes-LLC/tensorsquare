import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createAdminApp } from '../src/admin/app.js';
import { audit } from '../src/audit.js';
import { createOwner } from '../src/auth/owner.js';
import { base32Decode, currentStep, hotp, newTotpSecret } from '../src/auth/totp.js';
import { MIGRATIONS } from '../src/db/migrations.js';
import { requestDeletion } from '../src/deletion.js';
import { createHandoff, handoffPack, handoffText } from '../src/handoffs.js';
import { createPrincipal, getPrincipal, setPrincipalPolicy, setReadLimits } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import type { VectorIndex } from '../src/vectors/index.js';
import { makeDeps } from './helpers.js';

const PASSWORD = 'correct horse battery staple 42';
let server: Server | undefined;
afterEach(() => {
  server?.close();
  server = undefined;
});

const tags = (db: ReturnType<typeof makeDeps>['db'], id: string) => (db.prepare('SELECT tag FROM record_tags WHERE record_id = ? ORDER BY tag').all(id) as { tag: string }[]).map((t) => t.tag);

describe('QC389', () => {
  it('QC389-1 and 3: an escaped handoff tool name is protected, and a tagged record’s version moves', () => {
    const { db } = makeDeps();
    const escaped = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Session', source: 'claude-code', bodyMd: 'Called tensorbank\\_handoffs and read the pack.', originKind: 'source', reviewState: 'unreviewed' });
    const plain = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Session 2', source: 'claude-code', bodyMd: 'Called tensorbank_handoff.', originKind: 'source', reviewState: 'unreviewed' });
    // As migration 189 left it: tagged, its version unchanged.
    db.prepare("INSERT OR IGNORE INTO record_tags (record_id, tag, origin, created_at) VALUES (?, 'uncited-private', 'rule', '2026-01-01T00:00:00.000Z')").run(plain);
    db.prepare("UPDATE records SET updated_at = '2026-01-01T00:00:00.000Z' WHERE id IN (?, ?)").run(escaped, plain);
    // As migration 189 missed it: not tagged. The test bank is already at the latest schema: its index goes first.
    db.prepare('DELETE FROM record_tags WHERE record_id = ?').run(escaped);
    db.exec('DROP INDEX handoffs_via');
    const m = MIGRATIONS.find((x) => x.version === 190)!;
    db.exec(m.sql);
    m.run!(db);
    expect(tags(db, escaped)).toEqual(expect.arrayContaining(['owner-only', 'uncited-private']));
    const at = (id: string) => (db.prepare('SELECT updated_at FROM records WHERE id = ?').get(id) as { updated_at: string }).updated_at;
    expect(at(escaped)).not.toBe('2026-01-01T00:00:00.000Z');
    expect(at(plain)).not.toBe('2026-01-01T00:00:00.000Z');
  });

  it('QC389-2: supporting records are read in the final snapshot, after the wait', async () => {
    const { db } = makeDeps();
    const claude = createPrincipal(db, { kind: 'assistant', name: 'Claude Code' });
    const gone = insertRecord(db, { kind: 'source', type: 'note', title: 'Supplier delay', source: 'manual', bodyMd: 'The supplier delay moves the launch.', originKind: 'owner', reviewState: 'confirmed' });
    const h = createHandoff(db, 'owner', { to: 'Claude Code', goal: 'supplier delay launch' });
    // The record is deleted during the wait (the embedding).
    const vectors = { nearest: async () => {
      requestDeletion(db, [gone]);
      return [];
    } } as unknown as VectorIndex;
    const pack = await handoffPack(db, h.id, getPrincipal(db, claude.id)!, { vectors });
    expect(pack.supporting.map((s) => s.record_id)).not.toContain(gone);
  });

  it('QC389-6: the rendered pack stays within its budget', async () => {
    const { db } = makeDeps();
    const claude = createPrincipal(db, { kind: 'assistant', name: 'Claude Code' });
    const ids = Array.from({ length: 12 }, (_, i) => insertRecord(db, { kind: 'source', type: 'note', title: `Launch note ${i} ${'t'.repeat(150)}`, source: 'manual', bodyMd: `launch ${'word '.repeat(900)}`, originKind: 'owner', reviewState: 'confirmed' }));
    const h = createHandoff(db, 'owner', { to: 'Claude Code', goal: `launch ${'g'.repeat(900)}`, questions: Array.from({ length: 10 }, () => 'q'.repeat(290)), record_ids: ids.slice(0, 6) });
    for (const maxChars of [2000, 6000, 12000]) {
      const pack = await handoffPack(db, h.id, getPrincipal(db, claude.id)!, { maxChars });
      expect(handoffText(pack).length).toBeLessThanOrEqual(pack.budget_chars);
      expect(pack.pinned.length + pack.over_budget + pack.withheld).toBe(6);
    }
  });

  it('QC389-5: a dot’s preview is capped by the connection it comes through', async () => {
    const deps = makeDeps();
    const { db } = deps;
    const secret = newTotpSecret();
    await createOwner(db, { username: 'tom', password: PASSWORD, totpSecret: secret });
    server = createAdminApp(deps).listen(0, '127.0.0.1');
    await new Promise((r) => server!.once('listening', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const api = async (method: string, p: string, body?: unknown, token?: string) => {
      const res = await fetch(base + p, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, json: (await res.json().catch(() => null)) as Record<string, unknown> | null };
    };
    const token = (await api('POST', '/api/session', { password: PASSWORD, code: hotp(base32Decode(secret), currentStep()) })).json!.token as string;
    const chatgpt = createPrincipal(db, { kind: 'assistant', name: 'ChatGPT' });
    setReadLimits(db, chatgpt.id, JSON.stringify([{ field: 'project', value: 'Finance' }]));
    const dot = createPrincipal(db, { kind: 'agent', name: 'Astra' });
    setPrincipalPolicy(db, dot.id, null, JSON.stringify({ read: { everything: true, team: false, allow: [], deny: [] }, write: { project: 'Astra inbox', perHour: 60 } }));
    audit(db, { actor: dot.id, action: 'memory.index', outcome: 'ok', detail: { via: chatgpt.id } });
    const money = insertRecord(db, { kind: 'source', type: 'note', title: 'Budget', project: 'Finance', source: 'manual', bodyMd: 'Twelve thousand.', originKind: 'owner', reviewState: 'confirmed' });
    const h = createHandoff(db, 'owner', { to: 'Astra', goal: 'Check the budget.', record_ids: [money] });
    const seen = (await api('GET', `/api/handoffs/${h.id}/preview`, undefined, token)).json as { withheld: number; through: { name: string } | null };
    expect(seen).toMatchObject({ withheld: 1, through: { name: 'ChatGPT' } });
    expect((await api('GET', `/api/handoffs/${h.id}/preview?via=${dot.id}`, undefined, token)).status).toBe(400);
  });
});
