import { describe, expect, it } from 'vitest';
import { readFilter } from '../src/agents.js';
import { createPrincipal } from '../src/principals.js';
import { ingestSourceItem, setPinned } from '../src/records.js';
import { applyRetention, createRule, removeRule, restoreRecord, RetentionError, retentionView } from '../src/retention.js';
import { makeDeps } from './helpers.js';

const OLD = '2025-01-01T00:00:00.000Z';

describe('retention rules', () => {
  it('archives or retires old matching records, skips pinned ones, and restores on request', () => {
    const { db } = makeDeps();
    const rec = (ref: string, tags: string[], when = OLD) => {
      const id = ingestSourceItem(db, { source: 'claude-code', sourceRef: ref, type: 'note', title: `Note ${ref}`, bodyMd: `Body ${ref}.`, tags }).recordId;
      db.prepare('UPDATE records SET source_created_at = ?, created_at = ? WHERE id = ?').run(when, when, id);
      return id;
    };
    const oldScratch = rec('a', ['scratch']);
    const newScratch = rec('b', ['scratch'], new Date().toISOString());
    const pinned = rec('c', ['scratch']);
    setPinned(db, pinned, true);
    const oldLog = rec('d', ['log']);
    const other = rec('e', []);

    expect(() => createRule(db, { field: 'tag', value: 'scratch', days: 0, action: 'archive' })).toThrow(RetentionError);
    const archive = createRule(db, { field: 'tag', value: 'scratch', days: 30, action: 'archive' });
    createRule(db, { field: 'tag', value: 'log', days: 90, action: 'retire' });
    expect(retentionView(db).rules.map((r) => r.due)).toEqual([1, 1]);

    expect(applyRetention(db)).toBe(2);
    expect(applyRetention(db)).toBe(0);
    const state = (id: string) => (db.prepare('SELECT lifecycle_state FROM records WHERE id = ?').get(id) as { lifecycle_state: string }).lifecycle_state;
    expect([oldScratch, newScratch, pinned, oldLog, other].map(state)).toEqual(['archived', 'active', 'active', 'archived', 'active']);

    // A retired record is out of reach of apps; an archived one is still readable.
    const app = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const f = readFilter(app);
    const readable = (db.prepare(`SELECT r.id FROM records r WHERE ${f.sql}`).all(...f.args) as { id: string }[]).map((r) => r.id);
    expect(readable).toContain(oldScratch);
    expect(readable).not.toContain(oldLog);
    expect(retentionView(db).recent.map((a) => (a as { record_id: string }).record_id).sort()).toEqual([oldScratch, oldLog].sort());

    // Restoring brings it back and keeps rules off it.
    expect(restoreRecord(db, oldLog)).toBe(true);
    expect(restoreRecord(db, oldLog)).toBe(false);
    expect(state(oldLog)).toBe('active');
    const again = readFilter(app);
    expect((db.prepare(`SELECT r.id FROM records r WHERE ${again.sql}`).all(...again.args) as { id: string }[]).map((r) => r.id)).toContain(oldLog);
    expect(applyRetention(db)).toBe(0);
    expect(state(oldLog)).toBe('active');

    expect(removeRule(db, archive.id)).toBe(true);
    expect(retentionView(db).rules).toHaveLength(1);
  });
});
