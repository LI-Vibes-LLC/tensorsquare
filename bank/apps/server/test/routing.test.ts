import { describe, expect, it } from 'vitest';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal, getPrincipal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { mayTake, RoutingError, saveRoute } from '../src/routing.js';
import { createWorkItem, nextWork, pendingCount, submitResult } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

describe('worker routing', () => {
  it('the first worker gets new work, the next after the fallback, others never', () => {
    const { db } = makeDeps();
    const a = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Claude Code' }).id)!;
    const b = getPrincipal(db, createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' }).id)!;
    const c = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Plan notes for the launch.', originKind: 'owner', reviewState: 'confirmed' });
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
    const w = createWorkItem(db, 'summarize', [rec]);
    saveRoute(db, 'summarize', [a.id, b.id], 10, () => true);
    const ids = (p: typeof a) => nextWork(db, pb, 5, { principal: p }).items.map((i) => i.work_id);
    expect(ids(a)).toEqual([w]);
    expect(ids(b)).toEqual([]);
    expect(pendingCount(db, 'summarize', b)).toBe(0);
    expect(ids(c)).toEqual([]);
    expect(submitResult(db, pb, c, { work_id: w, playbook_version: pb.version, model: 'm', title: 't', summary_md: `Plan. [${rec}]` })).toMatchObject({ status: 'rejected', errors: [expect.stringMatching(/routed to another worker/)] });
    db.prepare("UPDATE work_items SET created_at = ? WHERE id = ?").run(new Date(Date.now() - 11 * 60_000).toISOString(), w);
    // Past the fallback, but a was handed it and still holds it (work.ts WORK_LEASE): b gets it once that hold lapses.
    expect(ids(b)).toEqual([]);
    db.prepare('UPDATE work_items SET lease_until = ? WHERE id = ?').run(new Date(Date.now() - 1).toISOString(), w);
    expect(ids(b)).toEqual([w]);
    expect(submitResult(db, pb, b, { work_id: w, playbook_version: pb.version, model: 'm', title: 't', summary_md: `Plan. [${rec}]` }).status).toBe('accepted');
  });

  it('routes are validated, and an unrouted task is anyone’s', () => {
    const { db } = makeDeps();
    expect(() => saveRoute(db, 'summarize', ['x'], 10, () => false)).toThrow(RoutingError);
    expect(() => saveRoute(db, 'summarize', [], 0, () => true)).toThrow(RoutingError);
    expect(mayTake({ task: 't', workers: [], fallback_minutes: 60, updated_at: null }, 'anyone', new Date().toISOString())).toBe(true);
  });
});
