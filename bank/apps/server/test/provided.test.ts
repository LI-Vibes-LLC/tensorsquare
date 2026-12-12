import { describe, expect, it } from 'vitest';
import { presetPolicy } from '../src/agents.js';
import { buildContextPack } from '../src/context.js';
import { purgeDeletions, requestDeletion } from '../src/deletion.js';
import { appFetch, appSearch, readable } from '../src/memory.js';
import { createPrincipal, getPrincipal, setPrincipalPolicy } from '../src/principals.js';
import { noteProvided, stopSharing } from '../src/provided.js';
import { insertRecord } from '../src/records.js';
import { makeDeps } from './helpers.js';

function setup() {
  const deps = makeDeps();
  const { db } = deps;
  const app = createPrincipal(db, { kind: 'assistant', name: 'Codex' });
  const bot = createPrincipal(db, { kind: 'agent', name: 'Juno' });
  setPrincipalPolicy(db, bot.id, null, JSON.stringify(presetPolicy('personal', 'Juno inbox', true)));
  const a = insertRecord(db, { kind: 'source', type: 'note', title: 'Lantern launch plan', source: 'manual', bodyMd: 'The Lantern launch moves to March after the supplier delay.', originKind: 'owner', reviewState: 'confirmed' });
  const b = insertRecord(db, { kind: 'source', type: 'note', title: 'Lantern budget', source: 'manual', bodyMd: 'The Lantern budget is twelve thousand for the launch.', originKind: 'owner', reviewState: 'unreviewed' });
  const calls = (pid: string) => db.prepare('SELECT * FROM provided_calls WHERE principal_id = ? ORDER BY at, rowid').all(pid) as { id: string; tool: string; ask: string | null; items: number }[];
  const items = (callId: string) => (db.prepare('SELECT record_id FROM provided_items WHERE call_id = ? ORDER BY rank').all(callId) as { record_id: string }[]).map((r) => r.record_id);
  return { deps, db, app, bot, a, b, calls, items };
}

describe('what was provided (F)', () => {
  it('records each search, fetch and context pack with the records it returned, in order', async () => {
    const { db, app, a, b, calls, items } = setup();
    const s = await appSearch(db, app, 'Lantern launch', 'http://127.0.0.1:7411');
    expect(s.results.length).toBeGreaterThan(0);
    appFetch(db, app, a, 'http://127.0.0.1:7411');
    appFetch(db, app, 'rec_00000000000000000000000000', 'http://127.0.0.1:7411'); // not one it may read: nothing kept
    await buildContextPack(db, app, { task: 'Summarise the Lantern launch' });
    const c = calls(app.id);
    expect(c.map((x) => x.tool)).toEqual(['search', 'fetch', 'context']);
    expect(items(c[0]!.id)).toEqual(s.results.map((r) => r.id));
    expect(items(c[1]!.id)).toEqual([a]);
    expect(items(c[2]!.id)).toEqual(expect.arrayContaining([a]));
    expect(c[0]!.ask).toBe('Lantern launch');
    void b;
  });

  it('keeps a query redacted, and a deleted record leaves the call without it (its quoting query scrubbed)', async () => {
    const { deps, db, app, a, calls, items } = setup();
    noteProvided(db, { principal: app, tool: 'search', ask: `notes api_key = "sk-live-${'abcdefghijklmnopqrstuvwx'}123456"`, ids: [a] });
    expect(calls(app.id)[0]!.ask).not.toContain('abcdefghijklmnopqrstuvwx');
    noteProvided(db, { principal: app, tool: 'search', ask: 'moves to March after the supplier', ids: [a] });
    requestDeletion(db, [a]);
    purgeDeletions(db, { artifactsDir: '/nonexistent', backupsDir: '/nonexistent' });
    const c = calls(app.id);
    expect(c.every((x) => items(x.id).length === 0)).toBe(true);
    expect(c[1]!.ask).not.toContain('supplier');
    void deps;
  });

  it('stop sharing: a deny rule for that record, in a bot’s policy or an app’s limits', () => {
    const { db, app, bot, a, b } = setup();
    expect(readable(db, getPrincipal(db, bot.id)!, a)).toBe(true);
    expect(stopSharing(db, bot.id, a)).toMatchObject({ where: 'policy' });
    expect(readable(db, getPrincipal(db, bot.id)!, a)).toBe(false);
    expect(readable(db, getPrincipal(db, bot.id)!, b)).toBe(true);
    expect(stopSharing(db, app.id, b)).toMatchObject({ where: 'limits' });
    expect(readable(db, getPrincipal(db, app.id)!, b)).toBe(false);
    expect(readable(db, getPrincipal(db, app.id)!, a)).toBe(true);
    // Twice: one rule.
    expect(stopSharing(db, app.id, b).rules).toBe(1);
    expect(() => stopSharing(db, app.id, 'not-a-record')).toThrow(/record id/);
  });
});

describe('QC386', () => {
  it('QC386-2: stopping sharing with one default-policy bot leaves the others alone', () => {
    const { db, a } = setup();
    const x = createPrincipal(db, { kind: 'agent', name: 'Xavi', team: 'ops' });
    const y = createPrincipal(db, { kind: 'agent', name: 'Yara', team: 'ops' });
    const shared = insertRecord(db, { kind: 'source', type: 'note', title: 'Team note', source: 'manual', bodyMd: 'A note the ops team saved.', originKind: 'agent', originPrincipalId: x.id, reviewState: 'unreviewed' });
    const before = readable(db, getPrincipal(db, y.id)!, shared);
    stopSharing(db, x.id, shared);
    expect(readable(db, getPrincipal(db, x.id)!, shared)).toBe(false);
    expect(readable(db, getPrincipal(db, y.id)!, shared)).toBe(before);
    expect(getPrincipal(db, y.id)!.policy ?? null).toBeNull();
    void a;
  });

  it('QC386-1: a query quoting a record is cleared as soon as its deletion is asked for', () => {
    const { db, app, a, calls } = setup();
    noteProvided(db, { principal: app, tool: 'search', ask: 'moves to March after the supplier', ids: [a] });
    requestDeletion(db, [a]);
    expect(calls(app.id)[0]!.ask).not.toContain('supplier');
  });
});
